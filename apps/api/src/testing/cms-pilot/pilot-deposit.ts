import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { openAccountingPeriod, openProviderAccount } from '../../modules/finance/index.js';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type TransactionContext,
} from '../../platform/index.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { connect } from '../../platform/db/testing/test-database.js';
import type { PilotApp } from './pilot-app.js';
import type { PilotApplication } from './pilot-admissions.js';
import { bookDate, type PilotBook, type PilotInvoice } from './pilot-finance.js';
import { call, expectCall, staffMember, staffToken, type PilotResponse } from './pilot-people.js';
import type { PilotWorld } from './pilot-world.js';

// The deposit half of the pilot journey (Milestone 2 task 5; Q-8): HQ's book
// (HQ collects pilot fees), an HQ default fee version with the intake's
// deposit item, and the deposit invoice to the applicant. Opening the
// accounting years and the provider account has no route (HQ's setup), so it
// runs through the finance module's exports; everything else is HTTP.

/** The intake's deposit, in minor units of the test currency XTS. */
export const DEPOSIT_MINOR = '15000';

/** Opens HQ's book: its finance people, this year and the next, and the fake provider account. */
export async function openHqBook(pilot: PilotApp): Promise<PilotBook> {
  const hqOfficer = await staffMember(pilot, HQ_TENANT_ID, 'hq_finance_officer');
  const hqApprover = await staffMember(pilot, HQ_TENANT_ID, 'hq_finance_approver');
  await pilot.syncGrants();
  const context = { tenantIds: [HQ_TENANT_ID], personId: hqOfficer.personId, scopeAll: false };
  const year = pilot.clock.now.getUTCFullYear();
  for (const y of [year, year + 1]) {
    await withTransactionContext(pilot.api.writer, context, (tx) =>
      openAccountingPeriod(tx, {
        tenantId: HQ_TENANT_ID,
        periodStart: `${y}-01-01`,
        periodEnd: `${y}-12-31`,
      }),
    );
  }
  const accountRef = `acct_hq_${randomUUID().slice(0, 8)}`;
  const providerAccountId = await withTransactionContext(pilot.api.writer, context, (tx) =>
    openProviderAccount(tx, {
      tenantId: HQ_TENANT_ID,
      provider: 'fake',
      accountRef,
      currency: 'XTS',
      timeZone: 'UTC',
      configSecretRef: 'ivu/payments/fake/example',
    }),
  );
  return {
    tenantId: HQ_TENANT_ID,
    people: { officer: hqOfficer, approver: hqApprover, hqOfficer, hqApprover },
    providerAccountId,
    accountRef,
  };
}

/** HQ's officer drafts a default fee version with the intake's deposit; HQ's approver approves it. */
export async function approvedDeposit(
  pilot: PilotApp,
  book: PilotBook,
  world: PilotWorld,
): Promise<{ versionId: string; depositItemId: string }> {
  const base = `/v1/tenants/${HQ_TENANT_ID}`;
  const officer = await staffToken(pilot, book.people.hqOfficer);
  const schedule = await expectCall<{ id: string; scope: string }>(
    201,
    pilot,
    'POST',
    `${base}/fee-schedules`,
    officer,
    { body: { code: `deposits-${randomUUID().slice(0, 8)}`, name: 'Example deposits' } },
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
            code: 'deposit',
            description: 'Example enrolment deposit',
            kind: 'deposit',
            amountMinor: DEPOSIT_MINOR,
            intakeId: world.intakeId,
          },
        ],
        installmentPlans: [],
      },
    },
  );
  const versionUrl = `${base}/fee-schedule-versions/${version.id}`;
  await expectCall(200, pilot, 'POST', `${versionUrl}/submit`, officer);
  await expectCall(
    200,
    pilot,
    'POST',
    `${versionUrl}/approve`,
    await staffToken(pilot, book.people.hqApprover),
  );
  return { versionId: version.id, depositItemId: version.items[0]!.id };
}

/** HQ's officer drafts the deposit invoice for a condition (the answer as it came). */
export async function draftDepositInvoice(
  pilot: PilotApp,
  book: PilotBook,
  personId: string,
  conditionId: string,
  fees: { versionId: string; depositItemId: string },
): Promise<PilotResponse<{ id: string; code?: string }>> {
  return call(
    pilot,
    'POST',
    `/v1/tenants/${HQ_TENANT_ID}/invoices`,
    await staffToken(pilot, book.people.hqOfficer),
    {
      body: {
        studentPersonId: personId,
        depositConditionId: conditionId,
        feeTenantId: HQ_TENANT_ID,
        feeScheduleVersionId: fees.versionId,
        dueOn: bookDate(pilot),
        lines: [{ feeItemId: fees.depositItemId }],
        billTo: { legalName: 'Example Applicant' },
      },
    },
  );
}

/** HQ's officer issues a draft. */
export async function issueDraft(
  pilot: PilotApp,
  book: PilotBook,
  invoiceId: string,
): Promise<PilotInvoice> {
  return expectCall<PilotInvoice>(
    200,
    pilot,
    'POST',
    `/v1/tenants/${HQ_TENANT_ID}/invoices/${invoiceId}/issue`,
    await staffToken(pilot, book.people.hqOfficer),
    { body: { issuedOn: bookDate(pilot) } },
  );
}

/** One condition of an offer, as the counsellor's view shows it. */
export interface PilotCondition {
  readonly id: string;
  readonly code: string;
  readonly status: string;
  readonly method: string | null;
}

/** The offer and its conditions, as the counsellor reads them. */
export async function counsellorOffer(
  pilot: PilotApp,
  world: PilotWorld,
  application: PilotApplication,
): Promise<{ id: string; status: string; conditions: PilotCondition[] }> {
  const view = await expectCall<{
    offers: { id: string; status: string; conditions: PilotCondition[] }[];
  }>(
    200,
    pilot,
    'GET',
    `/v1/tenants/${world.franchise}/applications/${application.id}/offers`,
    await staffToken(pilot, world.counsellor),
  );
  return view.offers[view.offers.length - 1]!;
}

/**
 * Moves an offer's acceptance back by `days` (test-only, as the table owner
 * in one committed transaction, its guards off), so the unpaid deadline has
 * passed.
 */
export async function backdateAcceptance(
  pilot: PilotApp,
  offerId: string,
  days: number,
): Promise<void> {
  const client = await connect(MIGRATOR_ROLE, pilot.db);
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE admissions.offers NO FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE admissions.offers DISABLE TRIGGER USER');
    await client.query(
      `UPDATE admissions.offers SET decided_at = decided_at - make_interval(days => $2)
        WHERE id = $1::uuid`,
      [offerId, days],
    );
    await client.query('ALTER TABLE admissions.offers ENABLE TRIGGER USER');
    await client.query('ALTER TABLE admissions.offers FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Moves an issued invoice's due date back by `days` (test-only, as the
 * table owner in one committed transaction, its guards off), so it is past
 * due.
 */
export async function backdateInvoiceDue(
  pilot: PilotApp,
  invoiceId: string,
  days: number,
): Promise<void> {
  const client = await connect(MIGRATOR_ROLE, pilot.db);
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE finance.invoices NO FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE finance.invoices DISABLE TRIGGER USER');
    await client.query(
      `UPDATE finance.invoices SET due_on = due_on - $2::int WHERE id = $1::uuid`,
      [invoiceId, days],
    );
    await client.query('ALTER TABLE finance.invoices ENABLE TRIGGER USER');
    await client.query('ALTER TABLE finance.invoices FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** The database's refusal of `statement` run as `role` in `context`, or `undefined` when it passed. */
export async function refusalOf(
  pilot: PilotApp,
  role: 'api' | 'worker',
  context: TransactionContext,
  statement: SQL,
): Promise<string | undefined> {
  const clients = role === 'api' ? pilot.api : pilot.worker;
  try {
    await withTransactionContext(clients.writer, context, (tx) => tx.execute(statement));
    return undefined;
  } catch (error) {
    let current: unknown = error;
    while (current instanceof Error && current.cause instanceof Error) current = current.cause;
    return current instanceof Error ? current.message : String(current);
  }
}
