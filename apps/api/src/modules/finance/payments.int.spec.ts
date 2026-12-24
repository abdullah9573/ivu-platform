import { randomUUID } from 'node:crypto';
import type { CreateFeeVersionRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../platform/index.js';
import { MemoryCacheStore } from '../../platform/cache/testing/memory-cache-store.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  createNetworkTenant,
  failureOf,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { createTestClients } from '../../platform/db/testing/test-database.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { readBookStatement } from './invoices/application/book-statement.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import {
  openAccountingPeriod,
  setAccountingPeriodStatus,
} from './ledger/application/ledger-writes.js';
import { readCheckoutSession, startCheckout } from './payments/application/checkout.js';
import { PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID } from './payments/application/payment-access.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import { receiveWebhook, type WebhookDeps } from './payments/application/webhooks.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
  type FakeWebhookEvent,
} from './payments/infrastructure/fake-payment-provider.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Hosted checkout and signed webhooks against the real database (Milestone
// 1 task 31 "Done when"; CMS-FIN-02, FINF-04; database design D5, D6
// "Webhooks", "Retries"; threat model INT-1, AUD-7; AGENTS.md section 4
// "Money is exact", "Retries are safe", "Tenant walls"). A replayed webhook
// posts one ledger entry; a bad signature stores nothing; the tenant comes
// only from the signed provider account; unallocated cash stays in the
// student's credit account; the database guards hold for direct writes.
// The clock is injected; tenants, people, amounts and the award disclosure
// (the fixture program authorization) are fake. scratch_payments is used
// only by this file.

const DB = 'scratch_payments';
const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2027-01-10T09:00:00Z');
const now = (): Date => CLOCK;
/** The fixture program authorization (refdata/fixtures/compliance.json). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
/** The fixture program that authorization covers (refdata/fixtures/curriculum.json). */
const FIXTURE_PROGRAM = '019b2a01-0000-7000-8000-000000000401';

describe('hosted checkout and signed webhooks (M1-31)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now,
  });
  let api: DatabaseClients;
  let deps: WebhookDeps;
  let bookA: string;
  let bookB: string;
  const officer = randomUUID();
  const approver = randomUUID();
  const accountA = `acct_example_a_${randomUUID().slice(0, 8)}`;
  const accountB = `acct_example_b_${randomUUID().slice(0, 8)}`;

  function writeRequest(personId: string, tenantId: string): FinanceWriteRequest {
    const key = `test-${randomUUID()}`;
    return {
      caller: { personId, tenantIds: [tenantId] },
      tenantId,
      idempotency: {
        key,
        route: 'POST /v1/tenants/{tenantId}/test',
        requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
      },
    };
  }

  function payRequest(body: unknown, key = `test-${randomUUID()}`): IdempotencyRequest {
    return {
      key,
      route: 'POST /v1/students/me/invoices/{invoiceId}/checkout-sessions',
      requestHash: idempotencyRequestHash({ method: 'POST', route: '/pay', body }),
    };
  }

  function asApi<T>(
    personId: string | null,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, { tenantIds, personId, scopeAll: false }, work);
  }

  /** An issued invoice of `tuition` minor units for a new student in `tenantId`. */
  async function issuedInvoice(
    tenantId: string,
    tuition = '100000',
    programId?: string,
    withPlan = false,
  ): Promise<{ readonly invoiceId: string; readonly student: string }> {
    const student = randomUUID();
    // A book bills only its own students (task 28b).
    await makeTestStudent(DB, { personId: student, tenantId });
    const schedule = await createFeeSchedule(api.writer, writeRequest(officer, tenantId), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
      ...(programId === undefined ? {} : { programId }),
    });
    const body: CreateFeeVersionRequest = {
      effectiveFrom: '2027-01-01',
      currency: XTS,
      items: [
        {
          code: 'tuition',
          description: 'Example tuition, one term',
          kind: 'tuition',
          amountMinor: tuition,
        },
      ],
      installmentPlans: withPlan
        ? [
            {
              code: 'two',
              name: 'Two installments',
              installments: [
                { dueOffsetDays: 0, shareBp: 5_000 },
                { dueOffsetDays: 30, shareBp: 5_000 },
              ],
            },
          ]
        : [],
    };
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(officer, tenantId),
      schedule.schedule.id,
      body,
    );
    await stepFeeVersion(api.writer, writeRequest(officer, tenantId), draft.version.id, {
      action: 'submit',
    });
    const approved = await stepFeeVersion(
      api.writer,
      writeRequest(approver, tenantId),
      draft.version.id,
      { action: 'approve' },
    );
    const invoice = await draftInvoice(api.writer, keyStore, writeRequest(officer, tenantId), {
      studentPersonId: student,
      feeTenantId: tenantId,
      feeScheduleVersionId: approved.version.id,
      ...(withPlan
        ? { installmentPlanId: approved.version.installmentPlans[0]!.id }
        : { dueOn: '2027-02-01' }),
      lines: [{ feeItemId: approved.version.items[0]!.id, quantity: 1 }],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    await issueInvoice(
      api.writer,
      writeRequest(officer, tenantId),
      invoice.invoice.id,
      '2027-01-10',
      now,
    );
    return { invoiceId: invoice.invoice.id, student };
  }

  async function pay(invoiceId: string, student: string, amountMinor: string) {
    const body = { amountMinor, disclosureId: DISCLOSURE };
    return startCheckout(
      { db: api.writer, provider },
      { personId: student },
      payRequest(body),
      invoiceId,
      body,
    );
  }

  function completed(
    account: string,
    sessionId: string,
    amountMinor: string,
    overrides: Partial<FakeWebhookEvent> = {},
  ): FakeWebhookEvent {
    return {
      id: `evt_${randomUUID()}`,
      type: 'checkout.session.completed',
      account,
      data: {
        session: `fake_cs_${sessionId.replaceAll('-', '')}`,
        reference: sessionId,
        payment: `fake_pi_${randomUUID()}`,
        amount_minor: amountMinor,
        currency: XTS,
        captured_at: String(Math.floor(CLOCK.getTime() / 1000) - 60),
      },
      ...overrides,
    };
  }

  function deliver(event: FakeWebhookEvent, secret = SECRET) {
    const { body, headers } = signedFakeWebhook(secret, event, CLOCK);
    return receiveWebhook(deps, 'fake', body, headers);
  }

  async function count(query: ReturnType<typeof sql>, tenantId: string): Promise<number> {
    return asApi(officer, [tenantId], async (tx) => {
      const result = await tx.execute<{ n: string }>(query);
      return Number(result.rows[0]!.n);
    });
  }

  async function paymentRow(
    tx: ContextTransaction,
    sessionId: string,
  ): Promise<{ readonly id: string; readonly entry: string }> {
    const result = await tx.execute<{ id: string; entry: string }>(
      sql`SELECT p.id::text AS id, p.journal_entry_id::text AS entry FROM finance.payments p
           WHERE p.tenant_id = ${bookA}::uuid AND p.checkout_session_id = ${sessionId}::uuid`,
    );
    return result.rows[0]!;
  }

  function openMinor(tenantId: string, invoiceId: string): Promise<number> {
    return count(
      sql`SELECT finance.invoice_open_minor(${tenantId}::uuid, ${invoiceId}::uuid) AS n`,
      tenantId,
    );
  }

  function paymentEntries(tenantId: string): Promise<number> {
    return count(
      sql`SELECT count(*) AS n FROM finance.journal_entries e
           WHERE e.tenant_id = ${tenantId}::uuid AND e.kind = 'payment'`,
      tenantId,
    );
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    bookA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    bookB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    for (const [tenantId, account] of [
      [bookA, accountA],
      [bookB, accountB],
    ] as const) {
      await asApi(officer, [tenantId], (tx) =>
        openAccountingPeriod(tx, {
          tenantId,
          periodStart: '2027-01-01',
          periodEnd: '2027-12-31',
        }),
      );
      // Only HQ configures payment collection (Q-8): HQ and the book in scope.
      await asApi(officer, [HQ_TENANT_ID, tenantId], async (tx) => {
        await openProviderAccount(tx, {
          tenantId,
          provider: 'fake',
          accountRef: account,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/example',
        });
      });
    }
    const counters = new MemoryCacheStore(now);
    deps = {
      db: api.writer,
      provider,
      counters,
      ratePerMinute: 10_000,
      refusals: new WebhookRefusalAudit(api.writer, counters, now),
      now,
    };
  });

  afterAll(async () => {
    await api.close();
  });

  describe('the student`s checkout (CMS-FIN-02, HEF-03)', () => {
    it('opens a hosted checkout at the open balance and records the confirmed award text', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const started = await pay(invoiceId, student, '100000');

      expect(started.start.checkoutUrl).toBe(`/app/fees/return?session=${started.start.sessionId}`);
      const row = await count(
        sql`SELECT count(*) AS n FROM finance.checkout_sessions s
             WHERE s.id = ${started.start.sessionId}::uuid AND s.status = 'open'
               AND s.disclosure_id = ${DISCLOSURE}::uuid AND s.amount_minor = 100000`,
        bookA,
      );
      expect(row).toBe(1);
    });

    it('returns the same live checkout for a second key: one balance, one checkout', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const first = await pay(invoiceId, student, '100000');
      const second = await pay(invoiceId, student, '100000');

      expect(second.start).toEqual(first.start);
    });

    it('without a plan, accepts only the whole open balance', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      for (const amount of ['99999', '100001', '1']) {
        await expect(pay(invoiceId, student, amount)).rejects.toMatchObject({
          response: { code: 'finance.amount_out_of_range' },
        });
      }
    });

    it('with a plan, accepts any amount from the next due installment to the open balance', async () => {
      // Two installments of 50000 (CMS-FIN-01).
      const { invoiceId, student } = await issuedInvoice(bookA, '100000', undefined, true);
      for (const amount of ['49999', '100001']) {
        await expect(pay(invoiceId, student, amount)).rejects.toMatchObject({
          response: { code: 'finance.amount_out_of_range' },
        });
      }
      const lower = await pay(invoiceId, student, '50000');
      const upper = await pay(invoiceId, student, '100000');
      const between = await pay(invoiceId, student, '70000');
      expect(new Set([lower, upper, between].map((s) => s.start.sessionId)).size).toBe(3);
      // A fourth live checkout for the same invoice is refused (shared provider account).
      await expect(pay(invoiceId, student, '60000')).rejects.toMatchObject({
        response: { code: 'finance.too_many_checkouts' },
      });
      // The same amount again still returns its live checkout.
      expect((await pay(invoiceId, student, '70000')).start).toEqual(between.start);
    });

    it('moves the floor to what is left of the next installment after a part payment', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA, '100000', undefined, true);
      const { start } = await pay(invoiceId, student, '70000');
      expect(await deliver(completed(accountA, start.sessionId, '70000'))).toBe('posted');
      // 70000 covers the first installment and 20000 of the second.
      await expect(pay(invoiceId, student, '29999')).rejects.toMatchObject({
        response: { code: 'finance.amount_out_of_range' },
      });
      await expect(pay(invoiceId, student, '30001')).rejects.toMatchObject({
        response: { code: 'finance.amount_out_of_range' },
      });
      expect((await pay(invoiceId, student, '30000')).start.sessionId).toBeDefined();
    });

    it('refuses an award disclosure that is not a signed authorization', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const body = { amountMinor: '100000', disclosureId: randomUUID() };
      await expect(
        startCheckout(
          { db: api.writer, provider },
          { personId: student },
          payRequest(body),
          invoiceId,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.disclosure_unknown' } });
    });

    it('accepts the award text of the invoice`s program and refuses another program`s', async () => {
      const own = await issuedInvoice(bookA, '100000', FIXTURE_PROGRAM);
      const started = await pay(own.invoiceId, own.student, '100000');
      expect(started.start.sessionId).toMatch(/^[0-9a-f-]{36}$/);

      const other = await issuedInvoice(bookA, '100000', randomUUID());
      await expect(pay(other.invoiceId, other.student, '100000')).rejects.toMatchObject({
        response: { code: 'finance.disclosure_mismatch' },
      });
    });

    it('answers a retried request with the same key with the same checkout', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const body = { amountMinor: '100000', disclosureId: DISCLOSURE };
      const request = payRequest(body);
      const call = () =>
        startCheckout(
          { db: api.writer, provider },
          { personId: student },
          request,
          invoiceId,
          body,
        );
      const first = await call();
      const replay = await call();

      expect(replay.outcome.replayed).toBe(true);
      expect(replay.start).toEqual(first.start);
    });

    it('finishes the same checkout when a retry follows a provider failure', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const body = { amountMinor: '100000', disclosureId: DISCLOSURE };
      const request = payRequest(body);
      const failing = Object.create(provider) as FakePaymentProvider;
      failing.createCheckoutSession = () => Promise.reject(new Error('provider timeout'));
      await expect(
        startCheckout(
          { db: api.writer, provider: failing },
          { personId: student },
          request,
          invoiceId,
          body,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.payment_provider_unavailable' } });

      const retried = await startCheckout(
        { db: api.writer, provider },
        { personId: student },
        request,
        invoiceId,
        body,
      );
      const sessions = await count(
        sql`SELECT count(*) AS n FROM finance.checkout_sessions s
             WHERE s.invoice_id = ${invoiceId}::uuid`,
        bookA,
      );
      expect(sessions).toBe(1);
      expect(retried.start.checkoutUrl).toBe(`/app/fees/return?session=${retried.start.sessionId}`);
    });

    it('answers 404 for another person`s invoice and for their checkout (TEN-01)', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const stranger = randomUUID();
      await expect(pay(invoiceId, stranger, '100000')).rejects.toMatchObject({ status: 404 });
      const mine = await pay(invoiceId, student, '100000');
      await expect(
        readCheckoutSession(api.writer, { personId: stranger }, mine.start.sessionId),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('the signed webhook (FINF-04, INT-1)', () => {
    it('posts a payment once: a replayed webhook posts no second ledger entry', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      const event = completed(accountA, start.sessionId, '100000');
      const before = await paymentEntries(bookA);

      expect(await deliver(event)).toBe('posted');
      expect(await deliver(event)).toBe('replayed');
      expect(await deliver(event)).toBe('replayed');

      expect(await paymentEntries(bookA)).toBe(before + 1);
      expect(await openMinor(bookA, invoiceId)).toBe(0);
      const seen = await readCheckoutSession(api.writer, { personId: student }, start.sessionId);
      expect(seen).toMatchObject({
        status: 'posted',
        balanceMinor: '0',
        amountMinor: '100000',
        currency: XTS,
      });
      expect(seen.receiptNumber).toMatch(/^RCT-2027-\d{6}$/);
    });

    it('counts a posted payment once in the book`s month for the franchise dashboard (M1-34, OPS-01)', async () => {
      const january = { from: '2027-01-01', to: '2027-02-01' };
      const totals = async (scope: string) =>
        (
          await readBookStatement(
            api.reader,
            { tenantIds: [scope], personId: officer, scopeAll: false },
            bookA,
            january,
          )
        ).find((total) => total.currency === XTS);
      const before = await totals(bookA);
      const { invoiceId, student } = await issuedInvoice(bookA, '70000');
      const { start } = await pay(invoiceId, student, '70000');
      const event = completed(accountA, start.sessionId, '70000');
      expect(await deliver(event)).toBe('posted');
      expect(await deliver(event)).toBe('replayed');
      const after = await totals(bookA);
      expect(BigInt(after!.collectedMinor) - BigInt(before?.collectedMinor ?? '0')).toBe(70_000n);
      expect(BigInt(after!.invoicedMinor) - BigInt(before?.invoicedMinor ?? '0')).toBe(70_000n);
      // Book B's scope never reads book A's money (TEN-01).
      expect(await totals(bookB)).toBeUndefined();
    });

    it('posts one payment for a provider payment that two events report', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      const first = completed(accountA, start.sessionId, '100000');
      const again = { ...first, id: `evt_${randomUUID()}` };
      const before = await paymentEntries(bookA);

      expect(await deliver(first)).toBe('posted');
      expect(await deliver(again)).toBe('duplicate_payment');
      expect(await paymentEntries(bookA)).toBe(before + 1);
    });

    it('keeps an overpayment in the student`s credit account as unallocated cash', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');

      expect(await deliver(completed(accountA, start.sessionId, '150000'))).toBe('posted');

      expect(await openMinor(bookA, invoiceId)).toBe(0);
      const credit = await count(
        sql`SELECT -coalesce(sum(l.amount_minor), 0) AS n
              FROM finance.journal_lines l
              JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
             WHERE a.tenant_id = ${bookA}::uuid AND a.code = ${`credit.student:${student}`}`,
        bookA,
      );
      expect(credit).toBe(50_000);
      const allocated = await count(
        sql`SELECT coalesce(sum(p.amount_minor), 0) AS n FROM finance.payment_allocations p
             WHERE p.tenant_id = ${bookA}::uuid AND p.invoice_id = ${invoiceId}::uuid`,
        bookA,
      );
      expect(allocated).toBe(100_000);
    });

    it('refuses a bad signature and stores nothing; the refusal is audited on HQ', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      const event = completed(accountA, start.sessionId, '100000');

      await expect(
        deliver(event, 'a-forger-secret-of-the-right-length-0000'),
      ).rejects.toMatchObject({ code: 'finance.webhook_refused' });

      const stored = await count(
        sql`SELECT count(*) AS n FROM finance.provider_events e
             WHERE e.provider_event_id = ${event.id}`,
        bookA,
      );
      expect(stored).toBe(0);
      const sealer = createTestClients('app_audit_sealer', DB);
      try {
        const { rows } = await sealer.writerPool.query<{ tenant_id: string; reason: string }>(
          `SELECT tenant_id::text, reason_code AS reason FROM audit.events
            WHERE action = 'finance.webhook.refused'`,
        );
        expect(rows).toContainEqual({
          tenant_id: HQ_TENANT_ID,
          reason: 'finance.webhook.signature_invalid',
        });
      } finally {
        await sealer.close();
      }
    });

    it('takes the tenant only from the signed account: another book`s session is not matched', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      // Signed for book B's account, naming book A's checkout.
      const event = completed(accountB, start.sessionId, '100000');
      const beforeA = await paymentEntries(bookA);

      expect(await deliver(event)).toBe('unmatched');

      expect(await paymentEntries(bookA)).toBe(beforeA);
      expect(await openMinor(bookA, invoiceId)).toBe(100_000);
      const inB = await count(
        sql`SELECT count(*) AS n FROM finance.provider_events e
             WHERE e.tenant_id = ${bookB}::uuid AND e.provider_event_id = ${event.id}
               AND e.result = 'unmatched'`,
        bookB,
      );
      expect(inB).toBe(1);
    });

    it('dates a payment by its capture in the book`s zone, not by when it was processed', async () => {
      // A book in UTC+5: captured 23:59 on 10 January there, processed after
      // midnight (00:05 on 11 January there).
      const book = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise K');
      const accountK = `acct_example_k_${randomUUID().slice(0, 8)}`;
      await asApi(officer, [book], (tx) =>
        openAccountingPeriod(tx, {
          tenantId: book,
          periodStart: '2027-01-01',
          periodEnd: '2027-12-31',
        }),
      );
      await asApi(officer, [HQ_TENANT_ID, book], (tx) =>
        openProviderAccount(tx, {
          tenantId: book,
          provider: 'fake',
          accountRef: accountK,
          currency: XTS,
          timeZone: 'Asia/Karachi',
          configSecretRef: 'ivu/payments/fake/example',
        }),
      );
      const { invoiceId, student } = await issuedInvoice(book);
      const { start } = await pay(invoiceId, student, '100000');
      const captured = new Date('2027-01-10T18:59:00Z');
      const processed = new Date('2027-01-10T19:05:00Z');
      const event = completed(accountK, start.sessionId, '100000');
      const late = {
        ...event,
        data: { ...event.data, captured_at: String(Math.floor(captured.getTime() / 1000)) },
      };
      const { body, headers } = signedFakeWebhook(SECRET, late, processed);

      expect(await receiveWebhook({ ...deps, now: () => processed }, 'fake', body, headers)).toBe(
        'posted',
      );

      const row = await asApi(officer, [book], async (tx) => {
        const result = await tx.execute<{
          payment_date: string;
          captured_at: string;
          effective_on: string;
          receipt_number: string;
        }>(
          sql`SELECT p.payment_date::text AS payment_date,
                     to_char(p.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS captured_at,
                     e.effective_on::text AS effective_on, p.receipt_number
                FROM finance.payments p
                JOIN finance.journal_entries e
                  ON e.tenant_id = p.tenant_id AND e.id = p.journal_entry_id
               WHERE p.tenant_id = ${book}::uuid AND p.checkout_session_id = ${start.sessionId}::uuid`,
        );
        return result.rows[0]!;
      });
      expect(row).toEqual({
        payment_date: '2027-01-10',
        captured_at: '2027-01-10T18:59:00Z',
        effective_on: '2027-01-10',
        receipt_number: expect.stringMatching(/^RCT-2027-\d{6}$/) as string,
      });
    });

    it('posts a payment captured in a since-closed period on the processing day, once', async () => {
      const book = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise J');
      const accountJ = `acct_example_j_${randomUUID().slice(0, 8)}`;
      const january = await asApi(officer, [book], (tx) =>
        openAccountingPeriod(tx, {
          tenantId: book,
          periodStart: '2027-01-01',
          periodEnd: '2027-01-31',
        }),
      );
      await asApi(officer, [book], (tx) =>
        openAccountingPeriod(tx, {
          tenantId: book,
          periodStart: '2027-02-01',
          periodEnd: '2027-12-31',
        }),
      );
      await asApi(officer, [HQ_TENANT_ID, book], (tx) =>
        openProviderAccount(tx, {
          tenantId: book,
          provider: 'fake',
          accountRef: accountJ,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/example',
        }),
      );
      const { invoiceId, student } = await issuedInvoice(book);
      const { start } = await pay(invoiceId, student, '100000');
      for (const status of ['closing', 'closed'] as const) {
        await asApi(officer, [book], (tx) =>
          setAccountingPeriodStatus(tx, {
            tenantId: book,
            periodId: january,
            status,
            reasonCode: 'month_end',
          }),
        );
      }
      const captured = new Date('2027-01-31T23:59:00Z');
      const processed = new Date('2027-02-01T00:03:00Z');
      const event = completed(accountJ, start.sessionId, '100000');
      const late = {
        ...event,
        data: { ...event.data, captured_at: String(Math.floor(captured.getTime() / 1000)) },
      };
      const { body, headers } = signedFakeWebhook(SECRET, late, processed);
      const lateDeps = { ...deps, now: () => processed };

      expect(await receiveWebhook(lateDeps, 'fake', body, headers)).toBe('posted');
      expect(await receiveWebhook(lateDeps, 'fake', body, headers)).toBe('replayed');

      const rows = await asApi(officer, [book], async (tx) => {
        const result = await tx.execute<{ payment_date: string; effective_on: string }>(
          sql`SELECT p.payment_date::text AS payment_date, e.effective_on::text AS effective_on
                FROM finance.payments p
                JOIN finance.journal_entries e
                  ON e.tenant_id = p.tenant_id AND e.id = p.journal_entry_id
               WHERE p.tenant_id = ${book}::uuid`,
        );
        return result.rows;
      });
      expect(rows).toEqual([{ payment_date: '2027-01-31', effective_on: '2027-02-01' }]);
    });

    it('closes an expired checkout and posts nothing', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');

      expect(
        await deliver({
          id: `evt_${randomUUID()}`,
          type: 'checkout.session.expired',
          account: accountA,
          data: { reference: start.sessionId },
        }),
      ).toBe('session_closed');
      const seen = await readCheckoutSession(api.writer, { personId: student }, start.sessionId);
      expect(seen.status).toBe('expired');
      expect(await openMinor(bookA, invoiceId)).toBe(100_000);
    });
  });

  describe('database guards (D6, D8)', () => {
    it('records provider money only through the verified webhook', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      await deliver(completed(accountA, start.sessionId, '40000'));
      // A finance officer of the book, writing directly, is refused.
      const failure = await failureOf(
        asApi(officer, [bookA], async (tx) => {
          const row = await paymentRow(tx, start.sessionId);
          await tx.execute(
            sql`INSERT INTO finance.payment_allocations (tenant_id, payment_id, invoice_id,
                                                         currency, amount_minor, journal_entry_id)
                VALUES (${bookA}::uuid, ${row.id}::uuid, ${invoiceId}::uuid, ${XTS}, 10000,
                        ${row.entry}::uuid)`,
          );
        }),
      );
      expect(failure.message).toContain('finance.webhook_only');
    });

    it('refuses an allocation whose ledger entry is not its own posting', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      await deliver(completed(accountA, start.sessionId, '40000'));
      // Even as the webhook service: the payment's own entry moves no receivable.
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          {
            tenantIds: [bookA],
            personId: null,
            servicePrincipalId: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID,
            scopeAll: false,
          },
          async (tx) => {
            const row = await paymentRow(tx, start.sessionId);
            await tx.execute(
              sql`INSERT INTO finance.payment_allocations (tenant_id, payment_id, invoice_id,
                                                           currency, amount_minor, journal_entry_id)
                  VALUES (${bookA}::uuid, ${row.id}::uuid, ${invoiceId}::uuid, ${XTS}, 10000,
                          ${row.entry}::uuid)`,
            );
          },
        ),
      );
      expect(failure.message).toContain('finance.allocation_invalid');
    });

    it('refuses changing a closed checkout and editing a payment', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      await deliver(completed(accountA, start.sessionId, '100000'));
      // Even the webhook service cannot reopen a completed checkout.
      const reopen = await failureOf(
        withTransactionContext(
          api.writer,
          {
            tenantIds: [bookA],
            personId: null,
            servicePrincipalId: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID,
            scopeAll: false,
          },
          (tx) =>
            tx.execute(
              sql`UPDATE finance.checkout_sessions SET status = 'open'
                   WHERE tenant_id = ${bookA}::uuid AND id = ${start.sessionId}::uuid`,
            ),
        ),
      );
      expect(reopen.message).toContain('finance.status_step_invalid');
      const edit = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(
            sql`UPDATE finance.payments SET status = 'failed'
                 WHERE tenant_id = ${bookA}::uuid AND checkout_session_id = ${start.sessionId}::uuid`,
          ),
        ),
      );
      expect(edit.code).toBe('42501');
    });

    it('registers one provider account reference for one book only', async () => {
      const failure = await failureOf(
        asApi(officer, [HQ_TENANT_ID, bookB], (tx) =>
          openProviderAccount(tx, {
            tenantId: bookB,
            provider: 'fake',
            accountRef: accountA,
            currency: 'XTS',
            timeZone: 'UTC',
            configSecretRef: 'ivu/payments/fake/example',
          }),
        ),
      );
      expect(failure.message).toContain('finance.provider_account_exists');
    });

    it('audits who opened each provider account (D12)', async () => {
      const sealer = createTestClients('app_audit_sealer', DB);
      try {
        const { rows } = await sealer.writerPool.query<{ tenant_id: string; actor_id: string }>(
          `SELECT tenant_id::text, actor_id::text FROM audit.events
            WHERE action = 'finance.provider_account.opened' AND target_type = 'finance.provider_account'`,
        );
        expect(rows).toContainEqual({ tenant_id: bookA, actor_id: officer });
        expect(rows).toContainEqual({ tenant_id: bookB, actor_id: officer });
      } finally {
        await sealer.close();
      }
    });

    it('refuses an allocation of one student`s payment to another student`s invoice', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      await deliver(completed(accountA, start.sessionId, '40000'));
      const someoneElse = await issuedInvoice(bookA);
      const failure = await failureOf(
        withTransactionContext(
          api.writer,
          {
            tenantIds: [bookA],
            personId: null,
            servicePrincipalId: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID,
            scopeAll: false,
          },
          async (tx) => {
            const row = await paymentRow(tx, start.sessionId);
            await tx.execute(
              sql`INSERT INTO finance.payment_allocations (tenant_id, payment_id, invoice_id,
                                                           currency, amount_minor, journal_entry_id)
                  VALUES (${bookA}::uuid, ${row.id}::uuid, ${someoneElse.invoiceId}::uuid, ${XTS},
                          10000, ${row.entry}::uuid)`,
            );
          },
        ),
      );
      expect(failure.message).toContain('only to its payer');
    });

    it('refuses a checkout status change by other API code in the book', async () => {
      const { invoiceId, student } = await issuedInvoice(bookA);
      const { start } = await pay(invoiceId, student, '100000');
      const failure = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(
            sql`UPDATE finance.checkout_sessions SET status = 'expired'
                 WHERE tenant_id = ${bookA}::uuid AND id = ${start.sessionId}::uuid`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.webhook_only');
    });

    it('lets only a caller whose scope holds HQ open a provider account', async () => {
      const failure = await failureOf(
        asApi(officer, [bookB], (tx) =>
          openProviderAccount(tx, {
            tenantId: bookB,
            provider: 'fake',
            accountRef: `acct_example_${randomUUID().slice(0, 8)}`,
            currency: 'XTS',
            timeZone: 'UTC',
            configSecretRef: 'ivu/payments/fake/example',
          }),
        ),
      );
      expect(failure.message).toContain('finance.provider_account_hq_only');
    });

    it('keeps payment rows inside their tenant for every login role (TEN-01)', async () => {
      // A paid invoice in each book, so every table has rows on both sides.
      for (const [tenantId, account] of [
        [bookA, accountA],
        [bookB, accountB],
      ] as const) {
        const { invoiceId, student } = await issuedInvoice(tenantId);
        const { start } = await pay(invoiceId, student, '100000');
        expect(await deliver(completed(account, start.sessionId, '100000'))).toBe('posted');
      }
      const probes: [string, string, 'app_api'[]][] = [
        ['finance.provider_accounts', 'status', ['app_api']],
        ['finance.checkout_sessions', 'status', ['app_api']],
        ['finance.provider_events', 'result', ['app_api']],
        ['finance.payments', 'status', ['app_api']],
        ['finance.payment_allocations', 'amount_minor', ['app_api']],
      ];
      const violations: string[] = [];
      for (const [table, updateColumn, readers] of probes) {
        violations.push(
          ...(await checkCrossTenantIsolation({
            database: DB,
            table,
            tenantColumn: 'tenant_id',
            own: bookA,
            other: bookB,
            readers,
            updateColumn,
          })),
        );
      }
      expect(violations).toEqual([]);
    });
  });
});
