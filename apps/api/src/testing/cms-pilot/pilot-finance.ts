import { randomUUID } from 'node:crypto';
import {
  openAccountingPeriod,
  openProviderAccount,
  signedFakeWebhook,
} from '../../modules/finance/index.js';
import { HQ_TENANT_ID, withTransactionContext } from '../../platform/index.js';
import { WEBHOOK_SECRET, type PilotApp } from './pilot-app.js';
import { tokenOf, type PilotApplicant } from './pilot-admissions.js';
import { ownerRows } from './pilot-owner.js';
import { call, expectCall, staffMember, staffToken, type PilotStaff } from './pilot-people.js';

// The billing half of the CMS pilot journey over the API (Milestone 1 task
// 68; CMS-FIN-01, CMS-FIN-02): the franchise's book, an approved fee
// schedule, an invoice to the student from it, hosted checkout through the
// fake provider and the provider's signed webhook. Opening the accounting
// years and the provider account has no route (HQ's setup), so it runs
// through the finance module's exports; everything else is HTTP.

/** The franchise's tuition, in minor units of the test currency XTS. */
export const TUITION_MINOR = '90000';

/** The finance people of a book (task 65 roles). */
export interface PilotFinancePeople {
  readonly officer: PilotStaff;
  readonly approver: PilotStaff;
  readonly hqOfficer: PilotStaff;
  readonly hqApprover: PilotStaff;
}

/** The franchise's book: its finance people and the fake provider account. */
export interface PilotBook {
  readonly tenantId: string;
  readonly people: PilotFinancePeople;
  readonly providerAccountId: string;
  readonly accountRef: string;
}

/** An issued invoice, as the issue route answered it. */
export interface PilotInvoice {
  readonly id: string;
  readonly invoiceNumber: string;
  readonly totalMinor: string;
}

/** The civil date of the finance clock (UTC, the book's time zone). */
export function bookDate(pilot: PilotApp): string {
  return pilot.clock.now.toISOString().slice(0, 10);
}

async function financePeople(pilot: PilotApp, tenantId: string): Promise<PilotFinancePeople> {
  const people = {
    officer: await staffMember(pilot, tenantId, 'finance_officer'),
    approver: await staffMember(pilot, tenantId, 'finance_approver'),
    hqOfficer: await staffMember(pilot, HQ_TENANT_ID, 'hq_finance_officer'),
    hqApprover: await staffMember(pilot, HQ_TENANT_ID, 'hq_finance_approver'),
  };
  await pilot.syncGrants();
  return people;
}

/** Opens the book: this year and the next, and the fake provider account (HQ's setup). */
export async function openBook(pilot: PilotApp, tenantId: string): Promise<PilotBook> {
  const people = await financePeople(pilot, tenantId);
  const year = pilot.clock.now.getUTCFullYear();
  const context = (tenantIds: string[]) => ({
    tenantIds,
    personId: people.officer.personId,
    scopeAll: false,
  });
  for (const y of [year, year + 1]) {
    await withTransactionContext(pilot.api.writer, context([tenantId]), (tx) =>
      openAccountingPeriod(tx, { tenantId, periodStart: `${y}-01-01`, periodEnd: `${y}-12-31` }),
    );
  }
  const accountRef = `acct_pilot_${randomUUID().slice(0, 8)}`;
  const providerAccountId = await withTransactionContext(
    pilot.api.writer,
    context([HQ_TENANT_ID, tenantId]),
    (tx) =>
      openProviderAccount(tx, {
        tenantId,
        provider: 'fake',
        accountRef,
        currency: 'XTS',
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
  );
  return { tenantId, people, providerAccountId, accountRef };
}

/** The officer drafts and submits the schedule; HQ's approver approves it (CMS-FIN-01). */
export async function approvedFees(
  pilot: PilotApp,
  book: PilotBook,
): Promise<{ versionId: string; tuitionItemId: string; status: string }> {
  const base = `/v1/tenants/${book.tenantId}`;
  const officer = await staffToken(pilot, book.people.officer);
  const schedule = await expectCall<{ id: string }>(
    201,
    pilot,
    'POST',
    `${base}/fee-schedules`,
    officer,
    {
      body: { code: `fees-${randomUUID().slice(0, 8)}`, name: 'Example pilot fees' },
    },
  );
  const version = await expectCall<{ id: string; items: { id: string }[] }>(
    201,
    pilot,
    'POST',
    `${base}/fee-schedules/${schedule.id}/versions`,
    officer,
    {
      body: {
        effectiveFrom: `${bookDate(pilot).slice(0, 7)}-01`,
        currency: 'XTS',
        items: [
          {
            code: 'tuition',
            description: 'Example tuition, one term',
            kind: 'tuition',
            amountMinor: TUITION_MINOR,
          },
        ],
        installmentPlans: [],
      },
    },
  );
  const versionUrl = `${base}/fee-schedule-versions/${version.id}`;
  await expectCall(200, pilot, 'POST', `${versionUrl}/submit`, officer);
  const approved = await expectCall<{ status: string }>(
    200,
    pilot,
    'POST',
    `${versionUrl}/approve`,
    await staffToken(pilot, book.people.hqApprover),
  );
  return { versionId: version.id, tuitionItemId: version.items[0]!.id, status: approved.status };
}

/** The officer bills the student the approved tuition and issues the invoice (CMS-FIN-01). */
export async function issuedInvoice(
  pilot: PilotApp,
  book: PilotBook,
  studentPersonId: string,
  fees: { versionId: string; tuitionItemId: string },
): Promise<PilotInvoice> {
  const base = `/v1/tenants/${book.tenantId}/invoices`;
  const officer = await staffToken(pilot, book.people.officer);
  const draft = await expectCall<{ id: string }>(201, pilot, 'POST', base, officer, {
    body: {
      studentPersonId,
      feeTenantId: book.tenantId,
      feeScheduleVersionId: fees.versionId,
      dueOn: bookDate(pilot),
      lines: [{ feeItemId: fees.tuitionItemId }],
      billTo: { legalName: 'Example Student' },
    },
  });
  return expectCall<PilotInvoice>(200, pilot, 'POST', `${base}/${draft.id}/issue`, officer, {
    body: { issuedOn: bookDate(pilot) },
  });
}

/** The student opens a hosted checkout for the whole invoice (CMS-FIN-02); returns the session. */
export async function openCheckout(
  pilot: PilotApp,
  student: PilotApplicant,
  invoice: PilotInvoice,
  disclosureId: string,
): Promise<{ sessionId: string; checkoutUrl: string }> {
  return expectCall(
    201,
    pilot,
    'POST',
    `/v1/students/me/invoices/${invoice.id}/checkout-sessions`,
    await tokenOf(pilot, student),
    { body: { amountMinor: invoice.totalMinor, disclosureId } },
  );
}

/** The fake provider's payment of a checkout: its event and payment reference. */
export interface PilotPaymentEvent {
  readonly eventId: string;
  readonly paymentRef: string;
  readonly sessionId: string;
  readonly amountMinor: string;
}

/** A completed-checkout event of the fake provider for the session. */
export function paymentEvent(sessionId: string, amountMinor: string): PilotPaymentEvent {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  return { eventId: `evt_${suffix}`, paymentRef: `fake_pi_${suffix}`, sessionId, amountMinor };
}

/** Delivers the provider's signed webhook for the payment (a replay sends the same event). */
export async function deliverWebhook(
  pilot: PilotApp,
  book: PilotBook,
  payment: PilotPaymentEvent,
): Promise<number> {
  const at = pilot.clock.now;
  const { body, headers } = signedFakeWebhook(
    WEBHOOK_SECRET,
    {
      id: payment.eventId,
      type: 'checkout.session.completed',
      account: book.accountRef,
      data: {
        session: `fake_cs_${payment.sessionId.replaceAll('-', '')}`,
        reference: payment.sessionId,
        payment: payment.paymentRef,
        amount_minor: payment.amountMinor,
        currency: 'XTS',
        captured_at: String(Math.floor(at.getTime() / 1000) - 5),
      },
    },
    at,
  );
  const response = await pilot.app.inject({
    method: 'POST',
    url: '/v1/payment-webhooks/fake',
    headers,
    payload: body,
  });
  return response.statusCode;
}

/** The book's journal entries (id and kind), as the officer reads them. */
export async function journalEntries(
  pilot: PilotApp,
  book: PilotBook,
): Promise<{ id: string; kind: string }[]> {
  const page = await expectCall<{ items: { id: string; kind: string }[] }>(
    200,
    pilot,
    'GET',
    `/v1/tenants/${book.tenantId}/ledger/journal-entries?limit=100`,
    await staffToken(pilot, book.people.officer),
  );
  return page.items.map((entry) => ({ id: entry.id, kind: entry.kind }));
}

/** One entry's signed line amounts (debits positive), exact, as the officer reads them. */
export async function entryAmounts(
  pilot: PilotApp,
  book: PilotBook,
  entryId: string,
): Promise<bigint[]> {
  const entry = await expectCall<{ lines: { amount: { amountMinor: string } }[] }>(
    200,
    pilot,
    'GET',
    `/v1/tenants/${book.tenantId}/ledger/journal-entries/${entryId}`,
    await staffToken(pilot, book.people.officer),
  );
  return entry.lines.map((line) => BigInt(line.amount.amountMinor));
}

/** The debit side of an entry, as a minor-unit string (the money it moved). */
export function debitTotal(amounts: readonly bigint[]): string {
  return amounts
    .filter((amount) => amount > 0n)
    .reduce((sum, amount) => sum + amount, 0n)
    .toString();
}

/** The student's checkout as they read it after paying (status, receipt, balance). */
export async function ownCheckout(
  pilot: PilotApp,
  student: PilotApplicant,
  sessionId: string,
): Promise<{ status: string; receiptNumber: string | null; balanceMinor: string }> {
  const response = await call<{
    status: string;
    receiptNumber: string | null;
    balanceMinor: string;
  }>(pilot, 'GET', `/v1/students/me/checkout-sessions/${sessionId}`, await tokenOf(pilot, student));
  return response.body;
}

/** The payment's id: no route lists payments, so it is read as the table owner. */
export async function paymentIdOf(pilot: PilotApp, paymentRef: string): Promise<string> {
  const rows = await ownerRows<{ id: string }>(
    pilot,
    ['finance.payments'],
    'SELECT id::text FROM finance.payments WHERE provider_payment_ref = $1',
    [paymentRef],
  );
  return rows[0]!.id;
}
