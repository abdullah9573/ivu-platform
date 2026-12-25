import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../platform/index.js';
import { MemoryCacheStore } from '../../platform/cache/testing/memory-cache-store.js';
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import {
  createNetworkTenant,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { createCalendar, createIntake, createSession } from '../sis/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { decideCreditNote, requestCreditNote } from './invoices/application/credit-notes.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import { startCheckout } from './payments/application/checkout.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import {
  listOwnInvoices,
  listOwnPayments,
  readCheckoutDisclosure,
  readOwnInvoice,
  readOwnPaymentPlan,
} from './payments/application/student-fees.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import { receiveWebhook } from './payments/application/webhooks.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
} from './payments/infrastructure/fake-payment-provider.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// A student's own fee reads and the HQ-book refusal against the real
// database (follow-up of Milestone 1 tasks 18 and 31 and Milestone 2 task 7;
// CMS-FIN-01, CMS-FIN-02, HEF-03, TEN-01; owner decision on PR #164). A
// student sees only their own invoices, the award text recorded at issue,
// their plans and their payments; an HQ-book program invoice without an
// enrollment of that program is refused at issue. People, amounts and the
// clock are fake. scratch_student_fee_reads is used only by this file.

const DB = 'scratch_student_fee_reads';
const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2027-01-10T09:00:00Z');
const now = (): Date => CLOCK;
const DAY = '2027-01-10';
/** The fixture program authorization and its program (refdata/fixtures). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
const FIXTURE_PROGRAM = '019b2a01-0000-7000-8000-000000000401';

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code?: unknown }).code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('a student`s own fee reads (CMS-FIN-01, CMS-FIN-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now,
  });
  const accountRef = `acct_example_${randomUUID().slice(0, 8)}`;
  let api: DatabaseClients;
  let book: string;
  let intakeId: string;
  const officer = randomUUID();
  const approver = randomUUID();

  function idem(route = 'POST /v1/tenants/{tenantId}/test'): IdempotencyRequest {
    const key = `test-${randomUUID()}`;
    return {
      key,
      route,
      requestHash: idempotencyRequestHash({ method: 'POST', route, body: key }),
    };
  }

  function writeRequest(
    tenantId: string,
    person = officer,
    scope = [tenantId],
  ): FinanceWriteRequest {
    return { caller: { personId: person, tenantIds: scope }, tenantId, idempotency: idem() };
  }

  /** An approved tuition version of 100000 for the fixture program, owned by `owner`. */
  async function programVersion(owner: string, plan = false, program = true) {
    const schedule = await createFeeSchedule(api.writer, writeRequest(owner), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
      ...(program ? { programId: FIXTURE_PROGRAM } : {}),
    });
    const draft = await createFeeVersion(api.writer, writeRequest(owner), schedule.schedule.id, {
      effectiveFrom: '2027-01-01',
      currency: XTS,
      items: [
        { code: 'tuition', description: 'Example tuition', kind: 'tuition', amountMinor: '100000' },
      ],
      installmentPlans: plan
        ? [
            {
              code: 'halves',
              name: 'Two halves',
              installments: [
                { dueOffsetDays: 0, shareBp: 5_000 },
                { dueOffsetDays: 30, shareBp: 5_000 },
              ],
            },
          ]
        : [],
    });
    await stepFeeVersion(api.writer, writeRequest(owner), draft.version.id, { action: 'submit' });
    return (
      await stepFeeVersion(api.writer, writeRequest(owner, approver), draft.version.id, {
        action: 'approve',
      })
    ).version;
  }

  /** Drafts an invoice of `owner`'s version for `student` in `bookId` and issues it. */
  async function issued(
    bookId: string,
    student: string,
    owner: string,
    scope: string[],
    plan = false,
    program = true,
  ) {
    const version = await programVersion(owner, plan, program);
    const draft = await draftInvoice(api.writer, keyStore, writeRequest(bookId, officer, scope), {
      studentPersonId: student,
      feeTenantId: owner,
      feeScheduleVersionId: version.id,
      ...(plan ? { installmentPlanId: version.installmentPlans[0]!.id } : { dueOn: '2027-02-01' }),
      lines: [{ feeItemId: version.items[0]!.id, quantity: 1 }],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    return issueInvoice(
      api.writer,
      writeRequest(bookId, officer, scope),
      draft.invoice.id,
      DAY,
      now,
    );
  }

  /** The student pays `amount` through checkout and the signed fake webhook. */
  async function pay(student: string, invoiceId: string, amount: string): Promise<void> {
    const { start } = await startCheckout(
      { db: api.writer, provider },
      { personId: student },
      idem('POST /v1/students/me/invoices/{invoiceId}/checkout-sessions'),
      invoiceId,
      { amountMinor: amount, disclosureId: DISCLOSURE },
    );
    const { body, headers } = signedFakeWebhook(
      SECRET,
      {
        id: `evt_${randomUUID()}`,
        type: 'checkout.session.completed',
        account: accountRef,
        data: {
          session: `fake_cs_${start.sessionId.replaceAll('-', '')}`,
          reference: start.sessionId,
          payment: `fake_pi_${randomUUID().replaceAll('-', '')}`,
          amount_minor: amount,
          currency: XTS,
          captured_at: String(Math.floor(CLOCK.getTime() / 1000) - 60),
        },
      },
      CLOCK,
    );
    const counters = new MemoryCacheStore(now);
    const deps = {
      db: api.writer,
      provider,
      counters,
      ratePerMinute: 10_000,
      refusals: new WebhookRefusalAudit(api.writer, counters, now),
      now,
    };
    expect(await receiveWebhook(deps, 'fake', body, headers)).toBe('posted');
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    book = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    for (const tenantId of [book, HQ_TENANT_ID]) {
      await withTransactionContext(
        api.writer,
        { tenantIds: [tenantId], personId: officer, scopeAll: false },
        (tx) =>
          openAccountingPeriod(tx, {
            tenantId,
            periodStart: '2027-01-01',
            periodEnd: '2027-12-31',
          }),
      );
    }
    await withTransactionContext(
      api.writer,
      { tenantIds: [HQ_TENANT_ID, book], personId: officer, scopeAll: false },
      (tx) =>
        openProviderAccount(tx, {
          tenantId: book,
          provider: 'fake',
          accountRef,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/example',
        }),
    );
    const structure = () => ({
      caller: { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] },
      idempotency: idem('POST /v1/test'),
    });
    const calendar = await createCalendar(api.writer, structure(), {
      code: 'CAL-FEEREADS',
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2027-FEEREADS',
      name: 'Example term 2027',
      startsOn: '2027-01-01',
      endsOn: '2027-06-30',
      timezone: 'UTC',
    });
    intakeId = (
      await createIntake(api.writer, structure(), {
        programVersionId: FIXTURE_PROGRAM_VERSION,
        sessionId: session.value.id,
        applicationDeadline: '2026-12-01T00:00:00Z',
      })
    ).value.id;
  }, 240_000);

  afterAll(async () => {
    await api?.close();
  });

  it('shows a student only their own invoices, the award text before paying and their payments (HEF-03, TEN-01)', async () => {
    const student = randomUUID();
    const stranger = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    const invoice = (await issued(book, student, book, [book])).invoice;

    const list = await listOwnInvoices(api.writer, { personId: student }, now);
    expect(list.items).toEqual([
      expect.objectContaining({
        id: invoice.id,
        balanceMinor: '100000',
        state: 'open',
        payable: true,
      }),
    ]);
    const detail = await readOwnInvoice(api.writer, { personId: student }, invoice.id, now);
    expect(detail.lines).toEqual([
      { lineNo: 1, feeKind: 'tuition', description: 'Example tuition', amountMinor: '100000' },
    ]);
    expect(detail.installments).toEqual([
      { dueOn: '2027-02-01', amountMinor: '100000', state: 'due' },
    ]);
    expect(await readCheckoutDisclosure(api.writer, { personId: student }, invoice.id)).toEqual({
      invoiceId: invoice.id,
      amountMinor: '100000',
      currency: XTS,
      award: {
        disclosureId: DISCLOSURE,
        awardingBody: 'Imperial Virtual University',
        recognitionNotes: '',
        source: 'invoice',
      },
    });
    // One installment is not a plan.
    expect(await readOwnPaymentPlan(api.writer, { personId: student }, now)).toEqual({ plans: [] });

    // Another person sees none of it.
    expect((await listOwnInvoices(api.writer, { personId: stranger }, now)).items).toEqual([]);
    expect(
      await problemOf(readCheckoutDisclosure(api.writer, { personId: stranger }, invoice.id)),
    ).toEqual({ status: 404, code: undefined });
    expect(await readOwnPaymentPlan(api.writer, { personId: stranger }, now)).toEqual({
      plans: [],
    });
    expect(
      await problemOf(readOwnInvoice(api.writer, { personId: stranger }, invoice.id, now)),
    ).toEqual({
      status: 404,
      code: undefined,
    });

    await pay(student, invoice.id, '100000');
    const payments = await listOwnPayments(api.writer, { personId: student });
    expect(payments.items).toEqual([
      expect.objectContaining({
        kind: 'payment',
        amountMinor: '100000',
        currency: XTS,
        state: 'paid',
      }),
    ]);
    const after = await readOwnInvoice(api.writer, { personId: student }, invoice.id, now);
    expect(after).toMatchObject({ balanceMinor: '0', state: 'paid', payable: false });
    expect((await listOwnPayments(api.writer, { personId: stranger })).items).toEqual([]);
  });

  it('refuses an HQ-book program invoice whose student has no enrollment of that program (owner decision on PR #164)', async () => {
    // Enrolled through the franchise under another authorization: no award text to record.
    const student = randomUUID();
    await makeTestStudent(DB, { personId: student, tenantId: book, intakeId });
    expect(
      await problemOf(issued(HQ_TENANT_ID, student, HQ_TENANT_ID, [HQ_TENANT_ID, book])),
    ).toEqual({
      status: 422,
      code: 'finance.invoice_enrollment_missing',
    });
  });

  it('lists the plan of an open invoice with each installment`s state today (CMS-FIN-01)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    // Two halves due on the issue day (2027-01-10) and 30 days later.
    const invoice = (await issued(book, student, book, [book], true)).invoice;
    const later = () => new Date('2027-01-20T09:00:00Z');
    expect(await readOwnPaymentPlan(api.writer, { personId: student }, later)).toEqual({
      plans: [
        {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          currency: XTS,
          totalMinor: '100000',
          instalments: [
            { dueOn: '2027-01-10', amountMinor: '50000', state: 'overdue' },
            { dueOn: '2027-02-09', amountMinor: '50000', state: 'due' },
          ],
        },
      ],
    });
    const list = await listOwnInvoices(api.writer, { personId: student }, later);
    expect(list.items.find((item) => item.id === invoice.id)?.state).toBe('overdue');
  });

  it('issues an HQ-book program invoice whose student has an enrollment of that program, with its award', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    const hq = (await issued(HQ_TENANT_ID, student, HQ_TENANT_ID, [HQ_TENANT_ID, book])).invoice;
    expect(hq.award?.disclosureId).toBe(DISCLOSURE);
  });

  it('keeps an invoice without recorded award text payable through the student`s own enrollment (FINF-07)', async () => {
    // Linked to the book but enrolled through HQ: the book records no award text.
    const student = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
      enrolledViaTenantId: HQ_TENANT_ID,
    });
    const invoice = (await issued(book, student, book, [book])).invoice;
    expect(invoice.award).toBeNull();
    const disclosure = await readCheckoutDisclosure(api.writer, { personId: student }, invoice.id);
    expect(disclosure.award).toMatchObject({ disclosureId: DISCLOSURE, source: 'enrollment' });
    await pay(student, invoice.id, '100000');
    const after = await readOwnInvoice(api.writer, { personId: student }, invoice.id, now);
    expect(after).toMatchObject({ state: 'paid', payable: false });
  });

  it('shows an invoice settled by a credit note alone as credited, not paid (CMS-FIN-01)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, { personId: student, tenantId: book, intakeId });
    const invoice = (await issued(book, student, book, [book])).invoice;
    const requested = await requestCreditNote(api.writer, writeRequest(book), invoice.id, {
      reasonCode: 'withdrawal',
      lines: [{ invoiceLineNo: 1, amountMinor: '100000' }],
    });
    await decideCreditNote(
      api.writer,
      writeRequest(book, approver),
      requested.creditNote.id,
      { action: 'approve', issuedOn: DAY },
      now,
    );
    const read = await readOwnInvoice(api.writer, { personId: student }, invoice.id, now);
    expect(read).toMatchObject({
      creditedMinor: '100000',
      paidMinor: '0',
      balanceMinor: '0',
      state: 'credited',
      payable: false,
    });
  });

  it('records the award of a completed enrollment on an HQ-book fee of that program (a resit or graduation fee)', async () => {
    const student = randomUUID();
    // Completed the fixture program, now active in another one.
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    const owner = await connect(MIGRATOR_ROLE, DB);
    try {
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE sis.program_enrollments NO FORCE ROW LEVEL SECURITY');
      await owner.query('ALTER TABLE sis.program_enrollments DISABLE TRIGGER USER');
      await owner.query(
        `UPDATE sis.program_enrollments SET status = 'completed', completed_on = DATE '2027-06-30'
          WHERE student_id = $1`,
        [student],
      );
      await owner.query('ALTER TABLE sis.program_enrollments ENABLE TRIGGER USER');
      await owner.query('ALTER TABLE sis.program_enrollments FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    await makeTestStudent(DB, { personId: student, tenantId: book, intakeId, reason: 'successor' });
    const hq = (await issued(HQ_TENANT_ID, student, HQ_TENANT_ID, [HQ_TENANT_ID, book])).invoice;
    expect(hq.award?.disclosureId).toBe(DISCLOSURE);
  });

  it('keeps an invoice without a program payable through the student`s own first enrollment (FINF-07)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    const invoice = (await issued(book, student, book, [book], false, false)).invoice;
    expect(invoice.award).toBeNull();
    const disclosure = await readCheckoutDisclosure(api.writer, { personId: student }, invoice.id);
    expect(disclosure.award).toMatchObject({ disclosureId: DISCLOSURE, source: 'enrollment' });
    await pay(student, invoice.id, '100000');
    const after = await readOwnInvoice(api.writer, { personId: student }, invoice.id, now);
    expect(after).toMatchObject({ state: 'paid', payable: false });
  });
});
