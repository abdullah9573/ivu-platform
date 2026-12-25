import { createHash, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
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
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import type { ObjectStorage } from '../files/index.js';
import { createCalendar, createIntake, createSession } from '../sis/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { decideCreditNote, requestCreditNote } from './invoices/application/credit-notes.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import { readBookStatement } from './invoices/application/book-statement.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import { readExitRefundObligations } from './refunds/application/exit-obligations.js';
import { requestWithdrawalRestCreditNote } from './refunds/application/withdrawal-rest-note.js';
import { startCheckout } from './payments/application/checkout.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import { receiveWebhook, type WebhookDeps } from './payments/application/webhooks.js';
import type { PaymentProvider, ProviderRefund } from './payments/domain/payment-provider.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
} from './payments/infrastructure/fake-payment-provider.js';
import { postRun, runReconciliation } from './reconciliation/application/runs.js';
import { decideOpening, requestOpening } from './reconciliation/application/openings.js';
import { importStatement } from './reconciliation/application/statements.js';
import type { StatementLineKind } from './reconciliation/domain/statement-parser.js';
import {
  FakeStatementParser,
  fakeStatementFile,
} from './reconciliation/infrastructure/fake-statement-parser.js';
import { decideRefundRule, proposeRefundRule } from './refunds/application/refund-rules.js';
import { publishRefundNotices, readRefundNotice } from './refunds/application/refund-notices.js';
import { decideRefund, requestRefund, sendRefund } from './refunds/application/refunds.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Refunds with dual approval and the franchise refund rules against the real
// database (Milestone 1 task 54 "Done when"; CMS-FIN-03, FINF-04, FINF-05,
// REG-06; milestone Decisions 36, 43, 45; AGENTS.md section 4 "Money is
// exact", "Retries are safe", "Tenant walls"). A self-approved refund, an
// approval without the approver permission, refunds above the captured
// amount or outside the rules and a refund to another payment method are
// refused; an approved refund posts one balanced reversal even when retried;
// the Decisions 36 amounts hold; a rule change needs a second HQ finance
// approver; every request and approval is audited; the statement match
// includes the refund. Payments arrive through the fake provider's signed
// webhook; the fake answers refunds. The clock of documents and payments is
// injected (2099); withdrawals and terms are past days, since the database
// refuses a withdrawal day that has not come yet. Tenants, people,
// references and amounts are fake. scratch_refunds is used only by this file.

const DB = 'scratch_refunds';
const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2099-01-10T09:00:00Z');
const now = (): Date => CLOCK;
/** Reconciliation runs ten days later: statements cover days that have ended. */
const later = (): Date => new Date('2099-01-20T09:00:00Z');
/** The fixture program authorization (refdata/fixtures/compliance.json). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
/** The day the fake captures payments and completes refunds. */
const DAY = '2099-01-10';
/** A 100-day term and a 30-day term (Decisions 36 examples). */
const TERM_100 = { startsOn: '2026-01-01', endsOn: '2026-04-10' } as const;
const TERM_30 = { startsOn: '2026-06-01', endsOn: '2026-06-30' } as const;

/** A tiny versioned bucket: the import only reads a pinned version. */
class ExampleBucket implements ObjectStorage {
  private readonly objects = new Map<string, Uint8Array>();

  put(key: string, bytes: Uint8Array): string {
    const versionId = randomUUID();
    this.objects.set(`${key}#${versionId}`, bytes);
    return versionId;
  }

  presignUpload(): never {
    throw new Error('not used');
  }

  presignDownload(): never {
    throw new Error('not used');
  }

  head(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  async *read(key: string, versionId: string): AsyncIterable<Uint8Array> {
    const bytes = this.objects.get(`${key}#${versionId}`);
    if (bytes === undefined) throw new Error('storage.not_found');
    await Promise.resolve();
    yield bytes;
  }
}

interface Book {
  readonly tenantId: string;
  readonly accountId: string;
  readonly accountRef: string;
  /** finance_officer of the franchise: requests refunds. */
  readonly officer: string;
  /** finance_approver of the franchise: approves them. */
  readonly approver: string;
  /** A second finance_officer, who holds no approval code. */
  readonly otherOfficer: string;
}

interface Item {
  readonly kind: 'tuition' | 'application';
  readonly amountMinor: string;
  readonly intakeId?: string;
}

interface Paid {
  readonly invoiceId: string;
  readonly payments: readonly { readonly id: string; readonly ref: string }[];
}

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: body.code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('refunds with dual approval and franchise refund rules (M1-54, CMS-FIN-03)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  /** How the fake provider answers the next refund. */
  let refundOutcome: ProviderRefund['status'] = 'succeeded';
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now,
    refundOutcome: () => refundOutcome,
  });
  /** Refund calls that reached the provider, and whether it is unreachable. */
  let refundCalls = 0;
  let providerDown = false;
  /** The fake, counting refund calls (the send checks come before any call). */
  const sending: PaymentProvider = {
    provider: provider.provider,
    createCheckoutSession: (request) => provider.createCheckoutSession(request),
    verifyWebhook: (body, headers, at) => provider.verifyWebhook(body, headers, at),
    createRefund: (request) => {
      refundCalls += 1;
      return providerDown
        ? Promise.reject(new Error('example network failure'))
        : provider.createRefund(request);
    },
  };
  const parser = new FakeStatementParser({ nodeEnv: 'test' });
  const storage = new ExampleBucket();
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let deps: WebhookDeps;
  let runbookA: string;
  let runbookB: string;
  let intake100: string;
  let intake30: string;
  // Fee, invoice and reconciliation steps (their own guards, tasks 18 and
  // 32) by people without refund roles.
  const feeOfficer = randomUUID();
  const feeApprover = randomUUID();
  const reconOfficer = randomUUID();
  const reconApprover = randomUUID();

  function idem(): IdempotencyRequest {
    const key = `test-${randomUUID()}`;
    return {
      key,
      route: 'POST /v1/tenants/{tenantId}/test',
      requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
    };
  }

  function writeRequest(
    personId: string,
    tenantId: string,
    tenantIds: readonly string[] = [tenantId],
  ): FinanceWriteRequest {
    return { caller: { personId, tenantIds }, tenantId, idempotency: idem() };
  }

  function asApi<T>(
    personId: string | null,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, { tenantIds, personId, scopeAll: false }, work);
  }

  /** A person with an approved grant of `roleCode` on `tenantId` (bootstrap runbook). */
  async function staff(tenantId: string, roleCode: string): Promise<string> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(roleCode));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: runbookA,
      approvedBy: runbookB,
    });
    return person.personId;
  }

  /** A new franchise book: an open year, the fake provider account and its finance staff. */
  async function newBook(): Promise<Book> {
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${randomUUID().slice(0, 6)}`,
    );
    const accountRef = `acct_example_${randomUUID().slice(0, 8)}`;
    await asApi(feeOfficer, [tenantId], (tx) =>
      openAccountingPeriod(tx, { tenantId, periodStart: '2099-01-01', periodEnd: '2099-12-31' }),
    );
    const accountId = await asApi(feeOfficer, [HQ_TENANT_ID, tenantId], (tx) =>
      openProviderAccount(tx, {
        tenantId,
        provider: 'fake',
        accountRef,
        currency: XTS,
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
    );
    return {
      tenantId,
      accountId,
      accountRef,
      officer: await staff(tenantId, 'finance_officer'),
      approver: await staff(tenantId, 'finance_approver'),
      otherOfficer: await staff(tenantId, 'finance_officer'),
    };
  }

  /** Pays `amount` of the invoice through checkout and the signed webhook. */
  async function pay(
    book: Book,
    student: string,
    invoiceId: string,
    amount: string,
  ): Promise<{ readonly id: string; readonly ref: string }> {
    const { start } = await startCheckout(
      { db: api.writer, provider },
      { personId: student },
      idem(),
      invoiceId,
      { amountMinor: amount, disclosureId: DISCLOSURE },
    );
    const ref = `fake_pi_${randomUUID().replaceAll('-', '')}`;
    const { body, headers } = signedFakeWebhook(
      SECRET,
      {
        id: `evt_${randomUUID()}`,
        type: 'checkout.session.completed',
        account: book.accountRef,
        data: {
          session: `fake_cs_${start.sessionId.replaceAll('-', '')}`,
          reference: start.sessionId,
          payment: ref,
          amount_minor: amount,
          currency: XTS,
          captured_at: String(Math.floor(CLOCK.getTime() / 1000) - 60),
        },
      },
      CLOCK,
    );
    expect(await receiveWebhook(deps, 'fake', body, headers)).toBe('posted');
    const id = await asApi(book.officer, [book.tenantId], async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT p.id::text AS id FROM finance.payments p
             WHERE p.tenant_id = ${book.tenantId}::uuid AND p.provider_payment_ref = ${ref}`,
      );
      return result.rows[0]!.id;
    });
    return { id, ref };
  }

  /**
   * An issued invoice of `items` in the book (the franchise's own local
   * fees), paid in full, or in the given installments (shares in basis
   * points, paid in order).
   */
  async function paidInvoice(
    book: Book,
    items: readonly Item[],
    installments: readonly number[] = [],
    paidShares: number = Math.max(installments.length, 1),
  ): Promise<Paid> {
    const student = randomUUID();
    const tenantId = book.tenantId;
    // A book bills only its own students (task 28b).
    // The HQ book bills a student with an active program enrollment (task 28b).
    await makeTestStudent(DB, {
      personId: student,
      tenantId: book.tenantId,
      ...(book.tenantId === HQ_TENANT_ID
        ? { intakeId: intake100, programVersionId: FIXTURE_PROGRAM_VERSION }
        : {}),
    });
    const schedule = await createFeeSchedule(api.writer, writeRequest(feeOfficer, tenantId), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
    });
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      schedule.schedule.id,
      {
        effectiveFrom: '2099-01-01',
        currency: XTS,
        items: items.map((item, index) => ({
          code: `${item.kind}-${index}`,
          description: `Example ${item.kind}`,
          kind: item.kind,
          amountMinor: item.amountMinor,
          ...(item.intakeId === undefined ? {} : { intakeId: item.intakeId }),
        })),
        installmentPlans:
          installments.length === 0
            ? []
            : [
                {
                  code: 'plan',
                  name: 'Example plan',
                  installments: installments.map((shareBp, index) => ({
                    dueOffsetDays: index * 30,
                    shareBp,
                  })),
                },
              ],
      },
    );
    await stepFeeVersion(api.writer, writeRequest(feeOfficer, tenantId), draft.version.id, {
      action: 'submit',
    });
    const approved = await stepFeeVersion(
      api.writer,
      writeRequest(feeApprover, tenantId),
      draft.version.id,
      { action: 'approve' },
    );
    const planId = approved.version.installmentPlans[0]?.id;
    const invoice = await draftInvoice(api.writer, keyStore, writeRequest(feeOfficer, tenantId), {
      studentPersonId: student,
      feeTenantId: tenantId,
      feeScheduleVersionId: approved.version.id,
      ...(planId === undefined ? { dueOn: '2099-02-01' } : { installmentPlanId: planId }),
      lines: approved.version.items.map((item) => ({ feeItemId: item.id, quantity: 1 })),
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    await issueInvoice(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      invoice.invoice.id,
      DAY,
      now,
    );
    const total = items.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
    const shares = installments.length === 0 ? [10_000] : installments;
    const payments = [];
    for (const share of shares.slice(0, paidShares)) {
      payments.push(
        await pay(
          book,
          student,
          invoice.invoice.id,
          ((total * BigInt(share)) / 10_000n).toString(),
        ),
      );
    }
    return { invoiceId: invoice.invoice.id, payments };
  }

  function refund(
    book: Book,
    paymentId: string,
    body: Parameters<typeof requestRefund>[3],
    who: string = book.officer,
  ) {
    return requestRefund(api.writer, writeRequest(who, book.tenantId), paymentId, body);
  }

  function decide(
    book: Book,
    refundId: string,
    action: 'approve' | 'reject',
    who: string = book.approver,
    request: FinanceWriteRequest = writeRequest(who, book.tenantId),
  ) {
    return decideRefund(api.writer, sending, request, refundId, action, now);
  }

  async function entitlement(
    book: Book,
    invoiceId: string,
    reason: string,
    withdrawnOn: string | null,
    term: { readonly startsOn: string; readonly endsOn: string } | null,
  ): Promise<string> {
    return asApi(book.officer, [book.tenantId], async (tx) => {
      const result = await tx.execute<{ minor: string }>(
        sql`SELECT finance.refund_entitlement_minor(${book.tenantId}::uuid, ${invoiceId}::uuid,
                     ${reason}, ${withdrawnOn}::date, ${term?.startsOn ?? null}::date,
                     ${term?.endsOn ?? null}::date, 10000, 2500)::text AS minor`,
      );
      return result.rows[0]!.minor;
    });
  }

  async function refundLines(book: Book, refundId: string): Promise<Record<string, string>> {
    return asApi(book.officer, [book.tenantId], async (tx) => {
      const result = await tx.execute<{ code: string; amount_minor: string }>(
        sql`SELECT a.code, l.amount_minor::text
              FROM finance.journal_entries e
              JOIN finance.journal_lines l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
              JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
             WHERE e.tenant_id = ${book.tenantId}::uuid AND e.source_type = 'finance.refund'
               AND e.source_id = ${refundId}::uuid`,
      );
      return Object.fromEntries(result.rows.map((row) => [row.code, row.amount_minor]));
    });
  }

  async function refundEntries(book: Book, refundId: string): Promise<number> {
    return asApi(book.officer, [book.tenantId], async (tx) => {
      const result = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::integer AS n FROM finance.journal_entries e
             WHERE e.tenant_id = ${book.tenantId}::uuid AND e.kind = 'refund'
               AND e.source_type = 'finance.refund' AND e.source_id = ${refundId}::uuid`,
      );
      return result.rows[0]!.n;
    });
  }

  async function auditCount(tenantId: string, targetId: string, action: string): Promise<number> {
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2 AND action = $3`,
      [tenantId, targetId, action],
    );
    return rows.length;
  }

  /** An HQ person with an approved grant of `roleCode` on the HQ tenant. */
  function hqHolder(roleCode: string): Promise<string> {
    return staff(HQ_TENANT_ID, roleCode);
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    const counters = new MemoryCacheStore(now);
    deps = {
      db: api.writer,
      provider,
      counters,
      ratePerMinute: 10_000,
      refusals: new WebhookRefusalAudit(api.writer, counters, now),
      now,
    };
    runbookA = (await registerFakePerson(api, keyStore, fakeEmail('runbook-a'))).personId;
    runbookB = (await registerFakePerson(api, keyStore, fakeEmail('runbook-b'))).personId;

    // The terms of the tuition intakes (sis structure, HQ data).
    const registrar = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => ({
      caller: registrar,
      idempotency: { ...idem(), route: 'POST /v1/test' },
    });
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${suffix}`,
      name: 'Example calendar',
    });
    const intakeOf = async (code: string, term: { startsOn: string; endsOn: string }) => {
      const session = await createSession(api.writer, structure(), calendar.value.id, {
        sessionType: 'term',
        code: `${code}-${suffix}`,
        name: `Example term ${code}`,
        startsOn: term.startsOn,
        endsOn: term.endsOn,
        timezone: 'UTC',
      });
      const intake = await createIntake(api.writer, structure(), {
        programVersionId: FIXTURE_PROGRAM_VERSION,
        sessionId: session.value.id,
        applicationDeadline: `${term.startsOn}T00:00:00Z`,
      });
      return intake.value.id;
    };
    intake100 = await intakeOf('T100', TERM_100);
    intake30 = await intakeOf('T30', TERM_30);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close()]);
  });

  describe('the pilot refund rules (Decisions 36)', () => {
    it('computes the withdrawal and cancellation amounts of the task 54 examples', async () => {
      const book = await newBook();
      const hundred = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      // Before the term: everything; after 1 day: 99000; after 25: 75000;
      // after 26 of 100: nothing.
      expect(await entitlement(book, hundred.invoiceId, 'withdrawal', '2025-12-31', TERM_100)).toBe(
        '100000',
      );
      expect(await entitlement(book, hundred.invoiceId, 'withdrawal', '2026-01-01', TERM_100)).toBe(
        '99000',
      );
      expect(await entitlement(book, hundred.invoiceId, 'withdrawal', '2026-01-25', TERM_100)).toBe(
        '75000',
      );
      expect(await entitlement(book, hundred.invoiceId, 'withdrawal', '2026-01-26', TERM_100)).toBe(
        '0',
      );
      // 99999 × 23 ÷ 30 = 76665.9, rounded toward zero.
      const odd = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '99999', intakeId: intake30 },
      ]);
      expect(await entitlement(book, odd.invoiceId, 'withdrawal', '2026-06-07', TERM_30)).toBe(
        '76665',
      );
      // The application fee only on a cancellation or a closure.
      const withFee = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
        { kind: 'application', amountMinor: '5000' },
      ]);
      expect(await entitlement(book, withFee.invoiceId, 'withdrawal', '2025-12-31', TERM_100)).toBe(
        '100000',
      );
      expect(await entitlement(book, withFee.invoiceId, 'program_cancelled', null, null)).toBe(
        '105000',
      );
      expect(await entitlement(book, withFee.invoiceId, 'franchise_closed', null, null)).toBe(
        '105000',
      );
    });
  });

  describe('dual approval (CMS-FIN-03)', () => {
    it('refunds a withdrawal after a second person approves it, posting one balanced reversal even when retried', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '75000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      expect(requested.refund).toMatchObject({
        status: 'requested',
        invoiceId: paid.invoiceId,
        amountMinor: '75000',
        entitlementMinor: '75000',
        allowanceMinor: '75000',
        termStartsOn: TERM_100.startsOn,
        termEndsOn: TERM_100.endsOn,
        ruleVersionId: null,
        requestedBy: book.officer,
      });
      const refundId = requested.refund.id;
      // The exit case of the book's franchise lists the refund in flight and
      // what the payment still holds (Milestone 1 task 51, FMS-10).
      const obligations = () =>
        readExitRefundObligations(
          api.reader,
          { tenantIds: [book.tenantId], personId: book.officer, scopeAll: false },
          book.tenantId,
        );
      expect(await obligations()).toEqual({
        refundsInFlight: 1,
        paymentsPending: 0,
        paymentsTruncated: false,
        payments: [
          {
            paymentId: paid.payments[0]!.id,
            currency: XTS,
            paidMinor: '100000',
            refundedMinor: '75000',
            remainingMinor: '25000',
          },
        ],
      });

      // The requester never approves; a finance officer holds no approval code.
      expect(await problemOf(decide(book, refundId, 'approve', book.officer))).toEqual({
        status: 403,
        code: 'finance.self_approval',
      });
      expect(await problemOf(decide(book, refundId, 'approve', book.otherOfficer))).toEqual({
        status: 403,
        code: 'finance.refund_permission',
      });

      const request = writeRequest(book.approver, book.tenantId);
      const approved = await decide(book, refundId, 'approve', book.approver, request);
      expect(approved.refund).toMatchObject({
        status: 'succeeded',
        decidedBy: book.approver,
        refundDate: DAY,
      });
      expect(approved.refund.journalEntryId).not.toBeNull();
      // Cr provider clearing / Dr deferred tuition revenue: the reverse of
      // the payment's cash and the invoice's credit, balanced.
      expect(await refundLines(book, refundId)).toEqual({
        deferred_tuition_revenue: '75000',
        'provider_clearing.fake': '-75000',
      });

      // The retried approval replays: still one posting (FINF-04).
      const replay = await decide(book, refundId, 'approve', book.approver, request);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.refund.journalEntryId).toBe(approved.refund.journalEntryId);
      expect(await refundEntries(book, refundId)).toBe(1);
      expect((await obligations()).refundsInFlight).toBe(0);
      // The franchise dashboard's statement of the book counts the refund
      // once, in its month, beside the payment (M1-34, OPS-01).
      const monthStart = `${DAY.slice(0, 7)}-01`;
      const nextMonth = new Date(`${monthStart}T00:00:00Z`);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      expect(
        await readBookStatement(
          api.reader,
          { tenantIds: [book.tenantId], personId: book.officer, scopeAll: false },
          book.tenantId,
          { from: monthStart, to: nextMonth.toISOString().slice(0, 10) },
        ),
      ).toEqual([
        expect.objectContaining({
          currency: XTS,
          collectedMinor: '100000',
          refundedMinor: '75000',
        }),
      ]);
      expect(
        await problemOf(
          sendRefund(
            api.writer,
            sending,
            writeRequest(book.approver, book.tenantId),
            refundId,
            now,
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_not_sendable' });

      // Every request and approval is audited (codes and ids only).
      expect(await auditCount(book.tenantId, refundId, 'finance.refund.requested')).toBe(1);
      expect(await auditCount(book.tenantId, refundId, 'finance.refund.approved')).toBe(1);
      expect(await auditCount(book.tenantId, refundId, 'finance.refund.succeeded')).toBe(1);
    });

    it('rejects a refund on the decision of a second person and audits it', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '20000' }]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '20000',
        reasonCode: 'program_cancelled',
      });
      const rejected = await decide(book, requested.refund.id, 'reject');
      expect(rejected.refund).toMatchObject({ status: 'rejected', decidedBy: book.approver });
      expect(await auditCount(book.tenantId, requested.refund.id, 'finance.refund.rejected')).toBe(
        1,
      );
      expect(await problemOf(decide(book, requested.refund.id, 'approve'))).toEqual({
        status: 409,
        code: 'finance.refund_decided',
      });
      // A rejected refund leaves the money refundable.
      const again = await refund(book, paid.payments[0]!.id, {
        amountMinor: '20000',
        reasonCode: 'program_cancelled',
      });
      expect(again.refund.status).toBe('requested');
    });
  });

  describe('limits (CMS-FIN-03, Decisions 36)', () => {
    it('refuses a refund outside the rules', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const payment = paid.payments[0]!.id;
      expect(
        await problemOf(
          refund(book, payment, {
            amountMinor: '75001',
            reasonCode: 'withdrawal',
            withdrawnOn: '2026-01-25',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_rules' });
      expect(
        await problemOf(
          refund(book, payment, {
            amountMinor: '1',
            reasonCode: 'withdrawal',
            withdrawnOn: '2026-01-26',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_rules' });
      // A withdrawal day that has not come yet.
      expect(
        await problemOf(
          refund(book, payment, {
            amountMinor: '1',
            reasonCode: 'withdrawal',
            withdrawnOn: '2199-01-01',
          }),
        ),
      ).toEqual({ status: 422, code: 'finance.refund_withdrawal_future' });
      // Tuition without an intake cannot be pro-rated.
      const noTerm = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '1000' }]);
      expect(
        await problemOf(
          refund(book, noTerm.payments[0]!.id, {
            amountMinor: '1',
            reasonCode: 'withdrawal',
            withdrawnOn: '2025-12-31',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_term_unknown' });
    });

    it('refuses refunds whose total would exceed the captured amount of the payment', async () => {
      const book = await newBook();
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [6000, 4000],
      );
      const [first, second] = paid.payments;
      expect(
        await problemOf(
          refund(book, first!.id, { amountMinor: '60001', reasonCode: 'program_cancelled' }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_payment' });
      const part = await refund(book, first!.id, {
        amountMinor: '50000',
        reasonCode: 'program_cancelled',
      });
      // A requested refund counts: 50000 + 10001 > 60000.
      expect(
        await problemOf(
          refund(book, first!.id, { amountMinor: '10001', reasonCode: 'program_cancelled' }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_payment' });
      await decide(book, part.refund.id, 'approve');
      const rest = await refund(book, first!.id, {
        amountMinor: '10000',
        reasonCode: 'program_cancelled',
      });
      expect((await decide(book, rest.refund.id, 'approve')).refund.status).toBe('succeeded');
      const other = await refund(book, second!.id, {
        amountMinor: '40000',
        reasonCode: 'program_cancelled',
      });
      expect((await decide(book, other.refund.id, 'approve')).refund.status).toBe('succeeded');
      // Everything paid is refunded: nothing more on either payment.
      expect(
        (
          await problemOf(
            refund(book, second!.id, { amountMinor: '1', reasonCode: 'program_cancelled' }),
          )
        ).status,
      ).toBe(409);
    });

    it('refunds tuition and the application fee on a cancellation, and never the application fee otherwise', async () => {
      const book = await newBook();
      const items: Item[] = [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
        { kind: 'application', amountMinor: '5000' },
      ];
      const withdrawn = await paidInvoice(book, items);
      expect(
        await problemOf(
          refund(book, withdrawn.payments[0]!.id, {
            amountMinor: '100001',
            reasonCode: 'withdrawal',
            withdrawnOn: '2025-12-31',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_rules' });
      const beforeTerm = await refund(book, withdrawn.payments[0]!.id, {
        amountMinor: '100000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2025-12-31',
      });
      expect((await decide(book, beforeTerm.refund.id, 'approve')).refund.status).toBe('succeeded');
      expect(await refundLines(book, beforeTerm.refund.id)).toEqual({
        deferred_tuition_revenue: '100000',
        'provider_clearing.fake': '-100000',
      });

      const closed = await paidInvoice(book, items);
      const closure = await refund(book, closed.payments[0]!.id, {
        amountMinor: '105000',
        reasonCode: 'franchise_closed',
      });
      expect((await decide(book, closure.refund.id, 'approve')).refund.status).toBe('succeeded');
      expect(await refundLines(book, closure.refund.id)).toEqual({
        deferred_tuition_revenue: '100000',
        fee_revenue: '5000',
        'provider_clearing.fake': '-105000',
      });
    });

    it('never refunds an invoice with an issued credit note (a credit note never raises the allowance)', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const note = await requestCreditNote(
        api.writer,
        writeRequest(feeOfficer, book.tenantId),
        paid.invoiceId,
        { reasonCode: 'billing_error', lines: [{ invoiceLineNo: 1, amountMinor: '20000' }] },
      );
      await decideCreditNote(
        api.writer,
        writeRequest(feeApprover, book.tenantId),
        note.creditNote.id,
        { action: 'approve', issuedOn: DAY },
        now,
      );
      expect(
        await problemOf(
          refund(book, paid.payments[0]!.id, {
            amountMinor: '1',
            reasonCode: 'withdrawal',
            withdrawnOn: '2026-01-25',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_credit_note_issued' });
    });

    it('refuses a break-glass approver (TEN-05: only standard grants move money)', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '1000' }]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '1000',
        reasonCode: 'program_cancelled',
      });
      const person = await registerFakePerson(api, keyStore, fakeEmail('break-glass'));
      const membershipId = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [book.tenantId, membershipId, person.personId],
        ),
      );
      const third = (await registerFakePerson(api, keyStore, fakeEmail('runbook-c'))).personId;
      await bootstrapGrant(DB, {
        tenantId: book.tenantId,
        membershipId,
        roleCode: 'finance_approver',
        requestedBy: runbookA,
        approvedBy: runbookB,
        breakGlass: { secondApprovedBy: third, validTo: new Date(Date.now() + 3_600_000) },
      });
      expect(
        await problemOf(decide(book, requested.refund.id, 'approve', person.personId)),
      ).toEqual({ status: 403, code: 'finance.refund_permission' });

      // Nor may the requester or a break-glass approver send an approved
      // refund: refused before the provider is ever called.
      refundOutcome = 'pending';
      try {
        expect((await decide(book, requested.refund.id, 'approve')).refund.status).toBe('sent');
      } finally {
        refundOutcome = 'succeeded';
      }
      const calls = refundCalls;
      const send = (who: string) =>
        sendRefund(api.writer, sending, writeRequest(who, book.tenantId), requested.refund.id, now);
      expect(await problemOf(send(book.officer))).toEqual({
        status: 403,
        code: 'finance.self_approval',
      });
      expect(await problemOf(send(person.personId))).toEqual({
        status: 403,
        code: 'finance.refund_permission',
      });
      expect(refundCalls).toBe(calls);
      expect(
        await auditCount(book.tenantId, requested.refund.id, 'finance.refund.send_requested'),
      ).toBe(0);
      expect((await send(book.approver)).refund.status).toBe('succeeded');
      expect(refundCalls).toBe(calls + 1);
      expect(
        await auditCount(book.tenantId, requested.refund.id, 'finance.refund.send_requested'),
      ).toBe(1);
    });

    it('refunds only to the original payment method', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '1000' }]);
      const otherAccount = await asApi(feeOfficer, [HQ_TENANT_ID, book.tenantId], (tx) =>
        openProviderAccount(tx, {
          tenantId: book.tenantId,
          provider: 'other-example',
          accountRef: `acct_other_${randomUUID().slice(0, 8)}`,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/other/example',
        }),
      );
      const failure = await failureOf(
        asApi(book.officer, [book.tenantId], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.refunds (tenant_id, payment_id, provider_account_id,
                                             amount_minor, reason_code)
                VALUES (${book.tenantId}::uuid, ${paid.payments[0]!.id}::uuid,
                        ${otherAccount}::uuid, 1000, 'program_cancelled')`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.refund_method_invalid');
    });
  });

  describe('the provider (FINF-04)', () => {
    it('keeps a pending refund sent until the provider finishes it, and a failed one frees the money', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '30000' }]);
      const payment = paid.payments[0]!.id;
      refundOutcome = 'pending';
      try {
        const pending = await refund(book, payment, {
          amountMinor: '30000',
          reasonCode: 'program_cancelled',
        });
        const sent = await decide(book, pending.refund.id, 'approve');
        expect(sent.refund).toMatchObject({ status: 'sent', journalEntryId: null });
        const still = await sendRefund(
          api.writer,
          sending,
          writeRequest(book.approver, book.tenantId),
          pending.refund.id,
          now,
        );
        expect(still.refund.status).toBe('sent');
        refundOutcome = 'succeeded';
        const done = await sendRefund(
          api.writer,
          sending,
          writeRequest(book.approver, book.tenantId),
          pending.refund.id,
          now,
        );
        expect(done.refund.status).toBe('succeeded');
        expect(await refundEntries(book, pending.refund.id)).toBe(1);

        const second = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '8000' }]);
        refundOutcome = 'failed';
        const refused = await refund(book, second.payments[0]!.id, {
          amountMinor: '8000',
          reasonCode: 'program_cancelled',
        });
        const failed = await decide(book, refused.refund.id, 'approve');
        expect(failed.refund).toMatchObject({ status: 'failed', journalEntryId: null });
        expect(await auditCount(book.tenantId, refused.refund.id, 'finance.refund.failed')).toBe(1);
        refundOutcome = 'succeeded';
        const retry = await refund(book, second.payments[0]!.id, {
          amountMinor: '8000',
          reasonCode: 'program_cancelled',
        });
        expect((await decide(book, retry.refund.id, 'approve')).refund.status).toBe('succeeded');
      } finally {
        refundOutcome = 'succeeded';
      }
    });
  });

  describe('franchise refund rules (REG-06, Decisions 45)', () => {
    it('takes effect only after a second HQ finance approver approves the change', async () => {
      const book = await newBook();
      const approverA = await hqHolder('hq_finance_approver');
      const approverB = await hqHolder('hq_finance_approver');
      const hqOfficer = await hqHolder('hq_finance_officer');
      // HQ roles inherit down: the caller's scope holds the franchise too.
      const hq = (person: string) =>
        writeRequest(person, HQ_TENANT_ID, [HQ_TENANT_ID, book.tenantId]);
      // Never in force on the day it is approved (task 54 domain review).
      const today = new Date().toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      // Never below the pilot default (Decisions 36, Milestone 2 task 6): a
      // franchise may only keep the pro-rata refund going longer.
      const body = { effectiveFrom: tomorrow, preTermRefundBp: 10000, proRataUntilBp: 5000 };

      expect(
        await problemOf(proposeRefundRule(api.writer, hq(hqOfficer), book.tenantId, body)),
      ).toEqual({ status: 403, code: 'finance.refund_rules_permission' });
      expect(
        await problemOf(
          proposeRefundRule(api.writer, hq(approverA), book.tenantId, {
            ...body,
            effectiveFrom: today,
          }),
        ),
      ).toEqual({ status: 422, code: 'finance.refund_rule_backdated' });
      for (const low of [
        { preTermRefundBp: 9999, proRataUntilBp: 5000 },
        { preTermRefundBp: 10000, proRataUntilBp: 2499 },
      ]) {
        expect(
          await problemOf(
            proposeRefundRule(api.writer, hq(approverA), book.tenantId, { ...body, ...low }),
          ),
        ).toEqual({ status: 422, code: 'finance.refund_rule_below_floor' });
      }
      // The database refuses it too, whoever writes it.
      expect(
        await asApi(approverA, [HQ_TENANT_ID, book.tenantId], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.refund_rule_versions
                  (tenant_id, rules_tenant_id, effective_from, pre_term_refund_bp,
                   pro_rata_until_bp)
                VALUES (${HQ_TENANT_ID}::uuid, ${book.tenantId}::uuid, ${tomorrow}::date, 5000,
                        5000)`,
          ),
        ).then(
          () => 'inserted',
          (error: Error) => ((error.cause ?? error) as { code?: string }).code,
        ),
      ).toBe('23514');
      const proposed = await proposeRefundRule(api.writer, hq(approverA), book.tenantId, body);
      expect(proposed.rule).toMatchObject({
        rulesTenantId: book.tenantId,
        versionNo: 1,
        status: 'proposed',
        proposedBy: approverA,
      });
      expect(
        await problemOf(proposeRefundRule(api.writer, hq(approverB), book.tenantId, body)),
      ).toEqual({ status: 409, code: 'finance.refund_rule_pending' });

      // A paid invoice before the change: the proposal is not in force yet.
      const paid = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const before = await refund(book, paid.payments[0]!.id, {
        amountMinor: '1',
        reasonCode: 'withdrawal',
        withdrawnOn: '2025-12-31',
      });
      expect(before.refund).toMatchObject({ ruleVersionId: null, entitlementMinor: '100000' });
      await decide(book, before.refund.id, 'reject');

      // The changer never approves; nor does anyone without the code.
      expect(
        await problemOf(decideRefundRule(api.writer, hq(approverA), proposed.rule.id, 'approve')),
      ).toEqual({ status: 403, code: 'finance.self_approval' });
      expect(
        await problemOf(decideRefundRule(api.writer, hq(hqOfficer), proposed.rule.id, 'approve')),
      ).toEqual({ status: 403, code: 'finance.refund_rules_permission' });
      const approved = await decideRefundRule(
        api.writer,
        hq(approverB),
        proposed.rule.id,
        'approve',
      );
      expect(approved.rule).toMatchObject({ status: 'approved', decidedBy: approverB });
      expect(
        await auditCount(HQ_TENANT_ID, proposed.rule.id, 'finance.refund_rule_version.proposed'),
      ).toBe(1);
      expect(
        await auditCount(HQ_TENANT_ID, proposed.rule.id, 'finance.refund_rule_version.approved'),
      ).toBe(1);

      // Invoices issued from its first day follow it: pro rata up to half the
      // term, so day 41 of 100 still refunds 59 of 100 (the default: none).
      const after = await refund(book, paid.payments[0]!.id, {
        amountMinor: '59000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-02-10',
      });
      expect(after.refund).toMatchObject({
        ruleVersionId: proposed.rule.id,
        entitlementMinor: '59000',
      });
      expect(
        await problemOf(
          refund(book, paid.payments[0]!.id, {
            amountMinor: '1',
            reasonCode: 'withdrawal',
            withdrawnOn: '2026-02-10',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_exceeds_rules' });
      // The franchise's own finance staff read their franchise's rules.
      const visible = await asApi(book.officer, [book.tenantId], async (tx) => {
        const result = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::integer AS n FROM finance.refund_rule_versions r
               WHERE r.rules_tenant_id = ${book.tenantId}::uuid`,
        );
        return result.rows[0]!.n;
      });
      expect(visible).toBe(1);
    });
  });

  describe('refund follow-ups (Milestone 2 task 6, CMS-FIN-03, REG-06)', () => {
    async function noteOf(book: Book, noteId: string) {
      return asApi(book.officer, [book.tenantId], async (tx) => {
        const note = await tx.execute<{ status: string; refund_id: string | null }>(
          sql`SELECT n.status, n.refund_id::text FROM finance.credit_notes n
               WHERE n.tenant_id = ${book.tenantId}::uuid AND n.id = ${noteId}::uuid`,
        );
        const lines = await tx.execute<{ invoice_line_no: number; amount_minor: string }>(
          sql`SELECT c.invoice_line_no, c.amount_minor::text FROM finance.credit_note_lines c
               WHERE c.tenant_id = ${book.tenantId}::uuid AND c.credit_note_id = ${noteId}::uuid
               ORDER BY c.line_no`,
        );
        return { ...note.rows[0]!, lines: lines.rows };
      });
    }

    async function openBalance(book: Book, invoiceId: string): Promise<string> {
      return asApi(book.officer, [book.tenantId], async (tx) => {
        const result = await tx.execute<{ minor: string }>(
          sql`SELECT finance.invoice_open_minor(${book.tenantId}::uuid,
                                                 ${invoiceId}::uuid)::text AS minor`,
        );
        return result.rows[0]!.minor;
      });
    }

    async function outboxIds(tenantId: string): Promise<string[]> {
      const relay = await connect('app_outbox_relay', DB);
      try {
        const result = await relay.query<{ aggregate_id: string }>(
          `SELECT aggregate_id::text FROM core.outbox
            WHERE tenant_id = $1 AND event_type = 'finance.refund_notice.succeeded'`,
          [tenantId],
        );
        return result.rows.map((row) => row.aggregate_id);
      } finally {
        await relay.end();
      }
    }

    function decideNote(book: Book, noteId: string, action: 'approve' | 'reject') {
      return decideCreditNote(
        api.writer,
        writeRequest(book.approver, book.tenantId),
        noteId,
        action === 'approve' ? { action, issuedOn: DAY } : { action },
        now,
      );
    }

    it("requests the credit note of a partly paid withdrawal's unpaid rest, issued only after the refund", async () => {
      const book = await newBook();
      // 100,000 in two halves; only the first is paid. Day 25 of 100: the
      // student owes 25,000 and no longer owes 75,000 (Decisions 36).
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [5000, 5000],
        1,
      );
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '25000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      expect(requested.refund).toMatchObject({
        allowanceMinor: '25000',
        entitlementMinor: '75000',
      });
      const noteId = requested.refund.creditNoteId;
      expect(noteId).not.toBeNull();
      // The unpaid 50,000 is all unearned: credited on the tuition line.
      expect(await noteOf(book, noteId!)).toEqual({
        status: 'requested',
        refund_id: requested.refund.id,
        lines: [{ invoice_line_no: 1, amount_minor: '50000' }],
      });
      expect(await auditCount(book.tenantId, noteId!, 'finance.credit_note.requested')).toBe(1);
      // Never issued before its refund has succeeded (that would block the refund).
      expect(await problemOf(decideNote(book, noteId!, 'approve'))).toEqual({
        status: 409,
        code: 'finance.credit_note_waits_for_refund',
      });
      const approved = await decide(book, requested.refund.id, 'approve');
      expect(approved.refund).toMatchObject({ status: 'succeeded', creditNoteId: noteId });
      const issued = await decideNote(book, noteId!, 'approve');
      expect(issued.creditNote.status).toBe('issued');
      // Nothing stays owed: 50,000 paid, 25,000 back, 50,000 credited of 100,000.
      expect(await openBalance(book, paid.invoiceId)).toBe('0');
    });

    it('requests the unpaid rest on its own when nothing paid is refundable (follow-up)', async () => {
      const book = await newBook();
      // 100,000 in four quarters; only the first (25,000) is paid.
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [2500, 2500, 2500, 2500],
        1,
      );
      const ask = (withdrawnOn: string, request = writeRequest(book.officer, book.tenantId)) =>
        requestWithdrawalRestCreditNote(api.writer, request, paid.invoiceId, { withdrawnOn });
      // Day 20: 20,000 earned, so 5,000 of the payment is refundable: the
      // refund route requests the note with its refund.
      expect(await problemOf(ask('2026-01-20'))).toEqual({
        status: 409,
        code: 'finance.withdrawal_refund_due',
      });
      // Day 25: exactly the earned 25,000 was paid; 75,000 is no longer owed.
      const request = writeRequest(book.officer, book.tenantId);
      const first = await ask('2026-01-25', request);
      const noteId = first.creditNote.id;
      // The approver reads the facts the amount rests on.
      expect(first.creditNote.withdrawal).toEqual({
        withdrawnOn: '2026-01-25',
        termStartsOn: expect.any(String),
        termEndsOn: expect.any(String),
        entitlementMinor: '75000',
      });
      expect(await noteOf(book, noteId)).toEqual({
        status: 'requested',
        refund_id: null,
        lines: [{ invoice_line_no: 1, amount_minor: '75000' }],
      });
      // A retry answers the same note; a second request finds the note open.
      expect((await ask('2026-01-25', request)).creditNote.id).toBe(noteId);
      expect(await problemOf(ask('2026-01-25'))).toEqual({
        status: 409,
        code: 'finance.withdrawal_nothing_unpaid',
      });
      expect(await auditCount(book.tenantId, noteId, 'finance.credit_note.requested')).toBe(1);
      // Another book's officer finds nothing; an approver (no
      // finance.refund.request) is refused by the database too.
      const other = await newBook();
      expect(
        await problemOf(
          requestWithdrawalRestCreditNote(
            api.writer,
            writeRequest(other.officer, other.tenantId),
            paid.invoiceId,
            { withdrawnOn: '2026-01-25' },
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
      expect(
        await problemOf(ask('2026-01-25', writeRequest(book.approver, book.tenantId))),
      ).toEqual({ status: 403, code: 'finance.refund_permission' });
      // The requester never issues it.
      expect(
        await problemOf(
          decideCreditNote(
            api.writer,
            writeRequest(book.officer, book.tenantId),
            noteId,
            { action: 'approve', issuedOn: DAY },
            now,
          ),
        ),
      ).toMatchObject({ status: 403 });
      // A second person issues it: nothing stays owed.
      expect((await decideNote(book, noteId, 'approve')).creditNote.status).toBe('issued');
      expect(await openBalance(book, paid.invoiceId)).toBe('0');
      // A future withdrawal day is refused.
      expect(await problemOf(ask('2999-01-01'))).toEqual({
        status: 422,
        code: 'finance.refund_withdrawal_future',
      });
    });

    it('checks the rest note again when it is issued: a later instalment refuses it (follow-up)', async () => {
      const book = await newBook();
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [2500, 2500, 2500, 2500],
        1,
      );
      const requested = await requestWithdrawalRestCreditNote(
        api.writer,
        writeRequest(book.officer, book.tenantId),
        paid.invoiceId,
        { withdrawnOn: '2026-01-25' },
      );
      const noteId = requested.creditNote.id;
      // The next instalment is paid between the request and the decision:
      // 25,000 of it is now refundable, so the note is refused at issue.
      const second = await pay(
        book,
        await studentOf(book, paid.invoiceId),
        paid.invoiceId,
        '25000',
      );
      expect(await problemOf(decideNote(book, noteId, 'approve'))).toEqual({
        status: 409,
        code: 'finance.credit_note_refund_open',
      });
      // No refund while the rest note is requested: reject it first.
      expect(
        await problemOf(
          refund(book, second.id, {
            amountMinor: '25000',
            reasonCode: 'withdrawal',
            withdrawnOn: '2026-01-25',
          }),
        ),
      ).toEqual({ status: 409, code: 'finance.withdrawal_rest_note_open' });
      await decideNote(book, noteId, 'reject');
      const refunded = await refund(book, second.id, {
        amountMinor: '25000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      expect(refunded.refund.status).toBe('requested');
    });

    it('refuses the rest note while a refund of the invoice is in flight (follow-up)', async () => {
      const book = await newBook();
      // Half paid; day 25: 25,000 of it is refundable, so a refund is requested.
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [2500, 2500, 2500, 2500],
        2,
      );
      await refund(book, paid.payments[0]!.id, {
        amountMinor: '25000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      expect(
        await problemOf(
          requestWithdrawalRestCreditNote(
            api.writer,
            writeRequest(book.officer, book.tenantId),
            paid.invoiceId,
            { withdrawnOn: '2026-01-25' },
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.credit_note_refund_open' });
    });

    it('credits nothing after the pro-rata window (follow-up)', async () => {
      const book = await newBook();
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [2500, 2500, 2500, 2500],
        1,
      );
      expect(
        await problemOf(
          requestWithdrawalRestCreditNote(
            api.writer,
            writeRequest(book.officer, book.tenantId),
            paid.invoiceId,
            { withdrawnOn: '2026-02-10' },
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.withdrawal_nothing_unpaid' });
    });

    it('requests nothing for a fully paid invoice and rejects the note with its refund', async () => {
      const book = await newBook();
      const full = await paidInvoice(book, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const whole = await refund(book, full.payments[0]!.id, {
        amountMinor: '75000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      expect(whole.refund.creditNoteId).toBeNull();
      const part = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [5000, 5000],
        1,
      );
      const requested = await refund(book, part.payments[0]!.id, {
        amountMinor: '50000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2025-12-31',
      });
      const noteId = requested.refund.creditNoteId!;
      await decide(book, requested.refund.id, 'reject');
      expect((await noteOf(book, noteId)).status).toBe('rejected');
      expect(await auditCount(book.tenantId, noteId, 'finance.credit_note.rejected')).toBe(1);
    });

    async function studentOf(book: Book, invoiceId: string): Promise<string> {
      return asApi(book.officer, [book.tenantId], async (tx) => {
        const result = await tx.execute<{ person: string }>(
          sql`SELECT i.bill_to_person_id::text AS person FROM finance.invoices i
               WHERE i.tenant_id = ${book.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
        );
        return result.rows[0]!.person;
      });
    }

    async function halfPaidWithdrawal(book: Book) {
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [5000, 5000],
        1,
      );
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '25000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      return { paid, refundId: requested.refund.id, noteId: requested.refund.creditNoteId! };
    }

    it('issues the note only after the refund succeeded, and a failed refund rejects it', async () => {
      const book = await newBook();
      const { refundId, noteId } = await halfPaidWithdrawal(book);
      refundOutcome = 'pending';
      try {
        const sent = await decide(book, refundId, 'approve');
        expect(sent.refund.status).toBe('sent');
        // Approved but not final: still refused (a refund may yet fail).
        expect(await problemOf(decideNote(book, noteId, 'approve'))).toEqual({
          status: 409,
          code: 'finance.credit_note_waits_for_refund',
        });
        refundOutcome = 'failed';
        const failed = await sendRefund(
          api.writer,
          sending,
          writeRequest(book.approver, book.tenantId),
          refundId,
          now,
        );
        expect(failed.refund.status).toBe('failed');
      } finally {
        refundOutcome = 'succeeded';
      }
      expect((await noteOf(book, noteId)).status).toBe('rejected');
    });

    it('refuses to issue the note once a later payment makes it more than is open', async () => {
      const book = await newBook();
      const { paid, refundId, noteId } = await halfPaidWithdrawal(book);
      // The second half is paid after the request: nothing is unpaid any more.
      const second = await pay(
        book,
        await studentOf(book, paid.invoiceId),
        paid.invoiceId,
        '50000',
      );
      await decide(book, refundId, 'approve');
      // That payment is refundable now: the note waits for its refund.
      expect(await problemOf(decideNote(book, noteId, 'approve'))).toEqual({
        status: 409,
        code: 'finance.credit_note_refund_open',
      });
      const rest = await refund(book, second.id, {
        amountMinor: '50000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      // One open credit of the rest per invoice: none for the second refund.
      expect(rest.refund.creditNoteId).toBeNull();
      await decide(book, rest.refund.id, 'approve');
      expect(await problemOf(decideNote(book, noteId, 'approve'))).toEqual({
        status: 409,
        code: 'finance.credit_note_exceeds_open',
      });
      expect((await noteOf(book, noteId)).status).toBe('requested');
    });

    it('waits with the note until every refundable payment is refunded (installments)', async () => {
      const book = await newBook();
      // 30/30/40, two payments made; day 25: refundable 60,000 - 25,000 = 35,000.
      const paid = await paidInvoice(
        book,
        [{ kind: 'tuition', amountMinor: '100000', intakeId: intake100 }],
        [3000, 3000, 4000],
        2,
      );
      const first = await refund(book, paid.payments[0]!.id, {
        amountMinor: '30000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      const noteId = first.refund.creditNoteId!;
      expect((await noteOf(book, noteId)).lines).toEqual([
        { invoice_line_no: 1, amount_minor: '40000' },
      ]);
      await decide(book, first.refund.id, 'approve');
      // 5,000 of the second payment is still refundable: the note waits, so
      // issuing it never blocks that refund (task 54: an issued note ends refunds).
      expect(await problemOf(decideNote(book, noteId, 'approve'))).toEqual({
        status: 409,
        code: 'finance.credit_note_refund_open',
      });
      const second = await refund(book, paid.payments[1]!.id, {
        amountMinor: '5000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      await decide(book, second.refund.id, 'approve');
      expect((await decideNote(book, noteId, 'approve')).creditNote.status).toBe('issued');
      expect(await openBalance(book, paid.invoiceId)).toBe('0');
    });

    it('tells the student once when a refund succeeds (in-app and email notice)', async () => {
      const book = await newBook();
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '20000' }]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '20000',
        reasonCode: 'program_cancelled',
      });
      await decide(book, requested.refund.id, 'approve');
      const worker = createTestClients('app_worker', DB);
      try {
        expect(await publishRefundNotices(worker.writer)).toBeGreaterThanOrEqual(1);
        const notices = await outboxIds(book.tenantId);
        expect(notices).toHaveLength(1);
        const facts = await withTransactionContext(
          worker.writer,
          { tenantIds: [book.tenantId], personId: null, scopeAll: false },
          (tx) => readRefundNotice(tx, notices[0]!),
        );
        const student = await asApi(book.officer, [book.tenantId], async (tx) => {
          const result = await tx.execute<{ person: string }>(
            sql`SELECT i.bill_to_person_id::text AS person FROM finance.invoices i
                 WHERE i.tenant_id = ${book.tenantId}::uuid AND i.id = ${paid.invoiceId}::uuid`,
          );
          return result.rows[0]!.person;
        });
        expect(facts).toMatchObject({ tenantId: book.tenantId, personId: student });
        // Another tenant's job never reads it (TEN-01); publishing twice adds nothing.
        expect(
          await withTransactionContext(
            worker.writer,
            { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
            (tx) => readRefundNotice(tx, notices[0]!),
          ),
        ).toBeUndefined();
        await publishRefundNotices(worker.writer);
        expect(await outboxIds(book.tenantId)).toHaveLength(1);
      } finally {
        await worker.close();
      }
    });

    it("applies HQ's own rules to HQ default tuition on the HQ book (settles the task 54 follow-up on HQ rules)", async () => {
      const hq: Book = {
        tenantId: HQ_TENANT_ID,
        accountId: '',
        accountRef: `acct_example_${randomUUID().slice(0, 8)}`,
        officer: await hqHolder('hq_finance_officer'),
        approver: await hqHolder('hq_finance_approver'),
        otherOfficer: await hqHolder('hq_finance_officer'),
      };
      await asApi(feeOfficer, [HQ_TENANT_ID], (tx) =>
        openAccountingPeriod(tx, {
          tenantId: HQ_TENANT_ID,
          periodStart: '2099-01-01',
          periodEnd: '2099-12-31',
        }),
      );
      await asApi(feeOfficer, [HQ_TENANT_ID], (tx) =>
        openProviderAccount(tx, {
          tenantId: HQ_TENANT_ID,
          provider: 'fake',
          accountRef: hq.accountRef,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/example',
        }),
      );
      const paid = await paidInvoice(hq, [
        { kind: 'tuition', amountMinor: '100000', intakeId: intake100 },
      ]);
      const requested = await refund(hq, paid.payments[0]!.id, {
        amountMinor: '75000',
        reasonCode: 'withdrawal',
        withdrawnOn: '2026-01-25',
      });
      const rules = await asApi(hq.officer, [HQ_TENANT_ID], async (tx) => {
        const result = await tx.execute<{ rules: string }>(
          sql`SELECT f.rules_tenant_id::text AS rules FROM finance.refunds f
               WHERE f.tenant_id = ${HQ_TENANT_ID}::uuid AND f.id = ${requested.refund.id}::uuid`,
        );
        return result.rows[0]!.rules;
      });
      // HQ default tuition on the HQ book: HQ's own rules (the pilot default here).
      expect(rules).toBe(HQ_TENANT_ID);
      expect(requested.refund).toMatchObject({ ruleVersionId: null, entitlementMinor: '75000' });
    });
  });

  /** A refund of a whole payment, succeeded, then its statement and proposed run. */
  async function refundedAndReconciled(book: Book) {
    const opening = await requestOpening(
      api.writer,
      writeRequest(reconOfficer, book.tenantId),
      book.accountId,
      { cutoffDate: DAY },
      later,
    );
    await decideOpening(
      api.writer,
      writeRequest(reconApprover, book.tenantId),
      opening.opening.id,
      'approve',
    );
    const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '100000' }]);
    const requested = await refund(book, paid.payments[0]!.id, {
      amountMinor: '100000',
      reasonCode: 'program_cancelled',
    });
    const done = await decide(book, requested.refund.id, 'approve');
    const refundRef = await asApi(book.officer, [book.tenantId], async (tx) => {
      const result = await tx.execute<{ ref: string }>(
        sql`SELECT f.provider_refund_ref AS ref FROM finance.refunds f
             WHERE f.tenant_id = ${book.tenantId}::uuid AND f.id = ${requested.refund.id}::uuid`,
      );
      return result.rows[0]!.ref;
    });
    const lines: { kind: StatementLineKind; providerRef: string; amountMinor: string }[] = [
      { kind: 'charge', providerRef: paid.payments[0]!.ref, amountMinor: '100000' },
      { kind: 'refund', providerRef: refundRef, amountMinor: '100000' },
    ];
    const bytes = fakeStatementFile({
      statementRef: `stmt_example_${randomUUID().slice(0, 8)}`,
      accountRef: book.accountRef,
      currency: XTS,
      periodStart: DAY,
      periodEnd: DAY,
      lines: lines.map((line) => ({ ...line, bookedOn: DAY })),
    });
    const fileId = await statementFile(book, bytes);
    const statement = await importStatement(
      api.writer,
      storage,
      parser,
      writeRequest(reconOfficer, book.tenantId),
      { providerAccountId: book.accountId, fileId },
      later,
    );
    const run = await runReconciliation(
      api.writer,
      writeRequest(reconOfficer, book.tenantId),
      statement.statement.id,
    );
    return { refund: done.refund, run: run.run };
  }

  /** A checked (`available`) statement upload, written as the table owner like the task 6 worker. */
  async function statementFile(book: Book, bytes: Uint8Array): Promise<string> {
    const id = randomUUID();
    const versionId = storage.put(`tenants/${book.tenantId}/files/${id}`, bytes);
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE core.files NO FORCE ROW LEVEL SECURITY');
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, 'finance.provider_statement', 'finance', $3, $4, 'text/csv',
                 'confidential', 'finance_provider_statement', $5, now() + interval '10 minutes')`,
        [
          book.tenantId,
          id,
          createHash('sha256').update(bytes).digest(),
          bytes.length,
          reconOfficer,
        ],
      );
      await client.query(
        `UPDATE core.files SET status = 'uploaded', uploaded_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [book.tenantId, id],
      );
      await client.query(
        `UPDATE core.files SET status = 'available', scan_status = 'clean',
                s3_version_id = $3, scanned_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [book.tenantId, id, versionId],
      );
      await client.query('ALTER TABLE core.files FORCE ROW LEVEL SECURITY');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
    return id;
  }

  describe('reconciliation (FINF-05, task 32)', () => {
    it('matches the statement refund line to the refund, and provider clearing nets to zero', async () => {
      const book = await newBook();
      const { refund: done, run } = await refundedAndReconciled(book);
      expect(run).toMatchObject({
        status: 'proposed',
        lineCount: 2,
        matchedCount: 2,
        openItemCount: 0,
        clearingBalanceMinor: '0',
      });
      const matches = await asApi(book.officer, [book.tenantId], async (tx) => {
        const result = await tx.execute<{ refund_id: string }>(
          sql`SELECT m.refund_id::text AS refund_id FROM finance.reconciliation_refund_matches m
               WHERE m.tenant_id = ${book.tenantId}::uuid AND m.run_id = ${run.id}::uuid`,
        );
        return result.rows.map((row) => row.refund_id);
      });
      expect(matches).toEqual([done.id]);
      const posted = await postRun(
        api.writer,
        writeRequest(reconApprover, book.tenantId),
        run.id,
        later,
        () => undefined,
      );
      expect(posted.run).toMatchObject({ status: 'posted', clearingBalanceMinor: '0' });
    });
  });

  describe('reconciliation races (task 54 commit review)', () => {
    it('refuses to post a run whose refund line succeeded after the run was proposed', async () => {
      const book = await newBook();
      const opening = await requestOpening(
        api.writer,
        writeRequest(reconOfficer, book.tenantId),
        book.accountId,
        { cutoffDate: DAY },
        later,
      );
      await decideOpening(
        api.writer,
        writeRequest(reconApprover, book.tenantId),
        opening.opening.id,
        'approve',
      );
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '100000' }]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '100000',
        reasonCode: 'program_cancelled',
      });
      // Approved, but the provider is unreachable: no reference recorded yet.
      providerDown = true;
      try {
        expect(await problemOf(decide(book, requested.refund.id, 'approve'))).toEqual({
          status: 503,
          code: 'finance.payment_provider_unavailable',
        });
      } finally {
        providerDown = false;
      }
      const refundRef = `fake_re_${requested.refund.id.replaceAll('-', '')}`;
      const bytes = fakeStatementFile({
        statementRef: `stmt_example_${randomUUID().slice(0, 8)}`,
        accountRef: book.accountRef,
        currency: XTS,
        periodStart: DAY,
        periodEnd: DAY,
        lines: [
          {
            kind: 'charge',
            providerRef: paid.payments[0]!.ref,
            amountMinor: '100000',
            bookedOn: DAY,
          },
          { kind: 'refund', providerRef: refundRef, amountMinor: '100000', bookedOn: DAY },
        ],
      });
      const statement = await importStatement(
        api.writer,
        storage,
        parser,
        writeRequest(reconOfficer, book.tenantId),
        { providerAccountId: book.accountId, fileId: await statementFile(book, bytes) },
        later,
      );
      // The run sees no refund of that reference: the whole line is queued.
      const first = await runReconciliation(
        api.writer,
        writeRequest(reconOfficer, book.tenantId),
        statement.statement.id,
      );
      expect(first.run.openItemCount).toBe(1);
      // The refund succeeds meanwhile and is posted.
      const sent = await sendRefund(
        api.writer,
        sending,
        writeRequest(book.approver, book.tenantId),
        requested.refund.id,
        now,
      );
      expect(sent.refund.status).toBe('succeeded');
      // Posting the stale run would take the refund out of clearing twice.
      expect(
        await problemOf(
          postRun(
            api.writer,
            writeRequest(reconApprover, book.tenantId),
            first.run.id,
            later,
            () => undefined,
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.refund_changed_since_run' });
      // Running the matching again matches the refund; it posts at zero.
      const second = await runReconciliation(
        api.writer,
        writeRequest(reconOfficer, book.tenantId),
        statement.statement.id,
      );
      expect(second.run).toMatchObject({ matchedCount: 2, openItemCount: 0 });
      const posted = await postRun(
        api.writer,
        writeRequest(reconApprover, book.tenantId),
        second.run.id,
        later,
        () => undefined,
      );
      expect(posted.run).toMatchObject({ status: 'posted', clearingBalanceMinor: '0' });
      expect(await refundEntries(book, requested.refund.id)).toBe(1);
    });
  });

  describe('reconciliation races, failed refunds (task 54 domain review)', () => {
    it('never lets a pending refund fail once an imported statement lists its line', async () => {
      const book = await newBook();
      const opening = await requestOpening(
        api.writer,
        writeRequest(reconOfficer, book.tenantId),
        book.accountId,
        { cutoffDate: DAY },
        later,
      );
      await decideOpening(
        api.writer,
        writeRequest(reconApprover, book.tenantId),
        opening.opening.id,
        'approve',
      );
      const paid = await paidInvoice(book, [{ kind: 'tuition', amountMinor: '40000' }]);
      const requested = await refund(book, paid.payments[0]!.id, {
        amountMinor: '40000',
        reasonCode: 'program_cancelled',
      });
      refundOutcome = 'pending';
      try {
        expect((await decide(book, requested.refund.id, 'approve')).refund.status).toBe('sent');
        const bytes = fakeStatementFile({
          statementRef: `stmt_example_${randomUUID().slice(0, 8)}`,
          accountRef: book.accountRef,
          currency: XTS,
          periodStart: DAY,
          periodEnd: DAY,
          lines: [
            {
              kind: 'charge',
              providerRef: paid.payments[0]!.ref,
              amountMinor: '40000',
              bookedOn: DAY,
            },
            {
              kind: 'refund',
              providerRef: `fake_re_${requested.refund.id.replaceAll('-', '')}`,
              amountMinor: '40000',
              bookedOn: DAY,
            },
          ],
        });
        const statement = await importStatement(
          api.writer,
          storage,
          parser,
          writeRequest(reconOfficer, book.tenantId),
          { providerAccountId: book.accountId, fileId: await statementFile(book, bytes) },
          later,
        );
        // The imported statement (no run yet) shows the money left: a later
        // "failed" answer is refused, so it is never freed for a second refund.
        refundOutcome = 'failed';
        expect(
          await problemOf(
            sendRefund(
              api.writer,
              sending,
              writeRequest(book.approver, book.tenantId),
              requested.refund.id,
              now,
            ),
          ),
        ).toEqual({ status: 409, code: 'finance.refund_settled_by_reconciliation' });
        expect(
          (
            await asApi(book.officer, [book.tenantId], (tx) =>
              tx.execute<{ status: string }>(
                sql`SELECT f.status FROM finance.refunds f
                     WHERE f.tenant_id = ${book.tenantId}::uuid
                       AND f.id = ${requested.refund.id}::uuid`,
              ),
            )
          ).rows[0]!.status,
        ).toBe('sent');
        // The run sees the pending refund: its line waits for it (no money
        // difference), and the run posts.
        const run = await runReconciliation(
          api.writer,
          writeRequest(reconOfficer, book.tenantId),
          statement.statement.id,
        );
        expect(run.run.openItemCount).toBe(1);
        const posted = await postRun(
          api.writer,
          writeRequest(reconApprover, book.tenantId),
          run.run.id,
          later,
          () => undefined,
        );
        expect(posted.run.status).toBe('posted');
      } finally {
        refundOutcome = 'succeeded';
      }
    });
  });

  describe('tenant walls (TEN-01)', () => {
    it('keeps refund rows, refund matches and refund rules inside their tenant for every login role', async () => {
      const books: Book[] = [];
      const approverA = await hqHolder('hq_finance_approver');
      const hq = (person: string, tenantId: string) =>
        writeRequest(person, HQ_TENANT_ID, [HQ_TENANT_ID, tenantId]);
      for (let index = 0; index < 2; index += 1) {
        const book = await newBook();
        await refundedAndReconciled(book);
        await proposeRefundRule(api.writer, hq(approverA, book.tenantId), book.tenantId, {
          effectiveFrom: '2099-01-01',
          preTermRefundBp: 10000,
          proRataUntilBp: 2500,
        });
        books.push(book);
      }
      const probes: [string, string, string][] = [
        ['finance.refunds', 'tenant_id', 'status'],
        ['finance.reconciliation_refund_matches', 'tenant_id', 'line_no'],
        ['finance.refund_rule_versions', 'rules_tenant_id', 'status'],
      ];
      const violations: string[] = [];
      for (const [table, tenantColumn, updateColumn] of probes) {
        violations.push(
          ...(await checkCrossTenantIsolation({
            database: DB,
            table,
            tenantColumn,
            own: books[0]!.tenantId,
            other: books[1]!.tenantId,
            readers: ['app_api'],
            updateColumn,
          })),
        );
      }
      expect(violations).toEqual([]);
    });
  });
});
