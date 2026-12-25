import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type IdempotencyRequest,
  type OperationalAlert,
} from '../../platform/index.js';
import { MemoryCacheStore } from '../../platform/cache/testing/memory-cache-store.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  createNetworkTenant,
  failureOf,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import type { ObjectStorage } from '../files/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import { startCheckout } from './payments/application/checkout.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import { receiveWebhook, type WebhookDeps } from './payments/application/webhooks.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
} from './payments/infrastructure/fake-payment-provider.js';
import { decideAdjustment, requestAdjustment } from './reconciliation/application/adjustments.js';
import {
  closeRun,
  listItems,
  postRun,
  readRun,
  runReconciliation,
} from './reconciliation/application/runs.js';
import { computeReport, readReport } from './reports/application/reports.js';
import { decideOpening, requestOpening } from './reconciliation/application/openings.js';
import {
  decideStatementVoid,
  importStatement,
  requestStatementVoid,
} from './reconciliation/application/statements.js';
import type { StatementLineKind } from './reconciliation/domain/statement-parser.js';
import { MAX_STATEMENT_LINES } from './reconciliation/domain/statement-parser.js';
import {
  FakeStatementParser,
  fakeStatementFile,
} from './reconciliation/infrastructure/fake-statement-parser.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Provider statement reconciliation against the real database (Milestone 1
// task 32 "Done when"; FINF-04, FINF-05, CMS-FIN-03; database design D6
// "Reconciliation", D16; AGENTS.md section 4 "Money is exact", "Retries are
// safe", "Tenant walls"). A test statement matches every payment and
// provider clearing nets to zero; a missing payment raises the alert; an
// import above the row cap and a formula cell are refused; the same file
// twice imports nothing; differences settle only through two-person
// adjustments; the guards hold for direct writes. Payments arrive through
// the fake provider's signed webhook. Each test uses its own book (one
// provider account each, so statement periods never meet). The clock is
// injected; tenants, people, references and amounts are fake.
// scratch_reconciliation is used only by this file.

const DB = 'scratch_reconciliation';
const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2027-01-10T09:00:00Z');
const now = (): Date => CLOCK;
/** Reconciliation runs ten days later: statements cover days that have ended. */
const RECONCILED_AT = new Date('2027-01-20T09:00:00Z');
const later = (): Date => RECONCILED_AT;
/** The fixture program authorization (refdata/fixtures/compliance.json). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
/** The day the fake captures payments (CLOCK minus a minute, UTC). */
const DAY = '2027-01-10';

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
}

interface Line {
  readonly kind: StatementLineKind;
  readonly providerRef: string;
  readonly amountMinor: string;
  readonly bookedOn?: string;
}

describe('provider statement reconciliation (M1-32, FINF-05)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now,
  });
  const parser = new FakeStatementParser({ nodeEnv: 'test' });
  const storage = new ExampleBucket();
  const alerts: OperationalAlert[] = [];
  const alert = (entry: OperationalAlert): void => {
    alerts.push(entry);
  };
  let api: DatabaseClients;
  let deps: WebhookDeps;
  const officer = randomUUID();
  const approver = randomUUID();
  const feeOfficer = randomUUID();
  const feeApprover = randomUUID();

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

  function asApi<T>(
    personId: string | null,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, { tenantIds, personId, scopeAll: false }, work);
  }

  async function count(query: ReturnType<typeof sql>, tenantId: string): Promise<number> {
    return asApi(officer, [tenantId], async (tx) => {
      const result = await tx.execute<{ n: string }>(query);
      return Number(result.rows[0]!.n);
    });
  }

  /** A new franchise book with an open year and the fake provider account. */
  /**
   * A new franchise book with an open year, the fake provider account and its
   * opening cutoff (requested by the officer, approved by the approver).
   */
  async function newBook(cutoff: string = DAY): Promise<Book> {
    const book = await newBookWithoutCutoff();
    const opening = await requestOpening(
      api.writer,
      writeRequest(officer, book.tenantId),
      book.accountId,
      { cutoffDate: cutoff },
      later,
    );
    await decideOpening(
      api.writer,
      writeRequest(approver, book.tenantId),
      opening.opening.id,
      'approve',
    );
    return book;
  }

  /** A new franchise book with an open year and the fake provider account only. */
  async function newBookWithoutCutoff(): Promise<Book> {
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${randomUUID().slice(0, 6)}`,
    );
    const accountRef = `acct_example_${randomUUID().slice(0, 8)}`;
    await asApi(officer, [tenantId], (tx) =>
      openAccountingPeriod(tx, { tenantId, periodStart: '2027-01-01', periodEnd: '2027-12-31' }),
    );
    const accountId = await asApi(officer, [HQ_TENANT_ID, tenantId], (tx) =>
      openProviderAccount(tx, {
        tenantId,
        provider: 'fake',
        accountRef,
        currency: XTS,
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
    );
    return { tenantId, accountId, accountRef };
  }

  /** A payment of `amount` through checkout and the signed webhook; returns its provider ref. */
  async function payment(
    book: Book,
    amount: string,
    capturedAt: Date = new Date(CLOCK.getTime() - 60_000),
  ): Promise<string> {
    const student = randomUUID();
    const tenantId = book.tenantId;
    // A book bills only its own students (task 28b).
    await makeTestStudent(DB, { personId: student, tenantId: book.tenantId });
    const schedule = await createFeeSchedule(api.writer, writeRequest(feeOfficer, tenantId), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
    });
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      schedule.schedule.id,
      {
        effectiveFrom: '2027-01-01',
        currency: XTS,
        items: [
          { code: 'tuition', description: 'Example tuition', kind: 'tuition', amountMinor: amount },
        ],
        installmentPlans: [],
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
    const invoice = await draftInvoice(api.writer, keyStore, writeRequest(feeOfficer, tenantId), {
      studentPersonId: student,
      feeTenantId: tenantId,
      feeScheduleVersionId: approved.version.id,
      dueOn: '2027-02-01',
      lines: [{ feeItemId: approved.version.items[0]!.id, quantity: 1 }],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    await issueInvoice(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      invoice.invoice.id,
      DAY,
      now,
    );
    const body = { amountMinor: amount, disclosureId: DISCLOSURE };
    const key = `test-${randomUUID()}`;
    const pay: IdempotencyRequest = {
      key,
      route: 'POST /v1/students/me/invoices/{invoiceId}/checkout-sessions',
      requestHash: idempotencyRequestHash({ method: 'POST', route: '/pay', body: key }),
    };
    const { start } = await startCheckout(
      { db: api.writer, provider },
      { personId: student },
      pay,
      invoice.invoice.id,
      body,
    );
    const ref = `fake_pi_${randomUUID().replaceAll('-', '')}`;
    const { body: raw, headers } = signedFakeWebhook(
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
          captured_at: String(Math.floor(capturedAt.getTime() / 1000)),
        },
      },
      CLOCK,
    );
    expect(await receiveWebhook(deps, 'fake', raw, headers)).toBe('posted');
    return ref;
  }

  /**
   * A checked (`available`) statement upload in the book, written as the
   * table owner like the task 6 worker would, with its bytes in storage.
   */
  async function statementFile(
    book: Book,
    bytes: Uint8Array,
    status: 'available' | 'uploaded' = 'available',
  ): Promise<string> {
    const id = randomUUID();
    const key = `tenants/${book.tenantId}/files/${id}`;
    const versionId = storage.put(key, bytes);
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE core.files NO FORCE ROW LEVEL SECURITY');
      await client.query(
        `INSERT INTO core.files (tenant_id, id, purpose, module, sha256, size_bytes, content_type,
           classification, retention_category, uploaded_by, upload_expires_at)
         VALUES ($1, $2, 'finance.provider_statement', 'finance', $3, $4, 'text/csv',
                 'confidential', 'finance_provider_statement', $5, now() + interval '10 minutes')`,
        [book.tenantId, id, createHash('sha256').update(bytes).digest(), bytes.length, officer],
      );
      await client.query(
        `UPDATE core.files SET status = 'uploaded', uploaded_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [book.tenantId, id],
      );
      if (status === 'available') {
        await client.query(
          `UPDATE core.files SET status = 'available', scan_status = 'clean',
                  s3_version_id = $3, scanned_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [book.tenantId, id, versionId],
        );
      }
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

  function statementBytes(
    book: Book,
    lines: readonly Line[],
    period: { readonly start: string; readonly end: string } = { start: DAY, end: DAY },
    statementRef = `stmt_example_${randomUUID().slice(0, 8)}`,
  ): Uint8Array {
    return fakeStatementFile({
      statementRef,
      accountRef: book.accountRef,
      currency: XTS,
      periodStart: period.start,
      periodEnd: period.end,
      lines: lines.map((line) => ({ ...line, bookedOn: line.bookedOn ?? period.start })),
    });
  }

  async function imported(book: Book, bytes: Uint8Array, importer = officer) {
    const fileId = await statementFile(book, bytes);
    return importStatement(
      api.writer,
      storage,
      parser,
      writeRequest(importer, book.tenantId),
      { providerAccountId: book.accountId, fileId },
      later,
    );
  }

  /** Imports a statement and proposes its run. */
  async function proposed(book: Book, lines: readonly Line[]) {
    const statement = await imported(book, statementBytes(book, lines));
    const run = await runReconciliation(
      api.writer,
      writeRequest(officer, book.tenantId),
      statement.statement.id,
    );
    return { statement: statement.statement, run: run.run };
  }

  function post(book: Book, runId: string, person = approver) {
    return postRun(api.writer, writeRequest(person, book.tenantId), runId, later, alert);
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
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

  describe('matching and posting (task 32 "Done when")', () => {
    it('matches every payment, posts fee and payout, and provider clearing nets to zero', async () => {
      const book = await newBook();
      const first = await payment(book, '100000');
      const second = await payment(book, '50000');
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: first, amountMinor: '100000' },
        { kind: 'charge', providerRef: second, amountMinor: '50000' },
        { kind: 'fee', providerRef: 'fake_fee_1', amountMinor: '4350' },
        { kind: 'payout', providerRef: 'fake_po_1', amountMinor: '145650' },
      ]);
      expect(run).toMatchObject({
        status: 'proposed',
        lineCount: 4,
        matchedCount: 4,
        openItemCount: 0,
        // Before posting, clearing holds the two payments.
        clearingBalanceMinor: '150000',
      });

      const posted = await post(book, run.id);
      expect(posted.run).toMatchObject({
        status: 'posted',
        approvedBy: approver,
        clearingBalanceMinor: '0',
        outOfBalance: false,
        feeTotalMinor: '4350',
        payoutTotalMinor: '145650',
      });
      expect(
        await count(
          sql`SELECT count(*) AS n FROM finance.journal_entries e
               WHERE e.tenant_id = ${book.tenantId}::uuid
                 AND e.source_type = 'finance.reconciliation_match'`,
          book.tenantId,
        ),
      ).toBe(2);

      const closed = await closeRun(api.writer, writeRequest(approver, book.tenantId), run.id);
      expect(closed.run).toMatchObject({ status: 'closed', closedBy: approver });
    });

    it('raises the alert when a payment is missing from the ledger, and an adjustment settles it', async () => {
      const book = await newBook();
      const known = await payment(book, '100000');
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: known, amountMinor: '100000' },
        // The provider took money the ledger never recorded.
        { kind: 'charge', providerRef: 'fake_pi_unrecorded_1', amountMinor: '20000' },
        { kind: 'payout', providerRef: 'fake_po_2', amountMinor: '120000' },
      ]);
      expect(run.openItemCount).toBe(1);

      alerts.length = 0;
      const posted = await post(book, run.id);
      expect(posted.run).toMatchObject({ outOfBalance: true, clearingBalanceMinor: '-20000' });
      expect(alerts).toEqual([
        expect.objectContaining({ code: 'reconciliation-out-of-balance', subject: run.id }),
      ]);
      const sealer = createTestClients('app_audit_sealer', DB);
      try {
        const { rows } = await sealer.writerPool.query<{ severity: string; reason: string }>(
          `SELECT severity, reason_code AS reason FROM audit.events
            WHERE tenant_id = $1 AND action = 'finance.reconciliation_run.out_of_balance'`,
          [book.tenantId],
        );
        expect(rows).toEqual([{ severity: 'high', reason: 'clearing_not_zero' }]);
      } finally {
        await sealer.close();
      }

      // Closing is refused while the item is open and clearing is not zero.
      await expect(
        closeRun(api.writer, writeRequest(approver, book.tenantId), run.id),
      ).rejects.toMatchObject({ response: { code: 'finance.run_items_open' } });

      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      expect(page.items).toEqual([
        expect.objectContaining({
          kind: 'charge_not_found',
          providerRef: 'fake_pi_unrecorded_1',
          differenceMinor: '20000',
        }),
      ]);
      const requested = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        { itemId: page.items[0]!.id, amountMinor: '20000', reasonCode: 'unrecorded_payment' },
      );
      // The requester never approves their own adjustment (D16).
      await expect(
        decideAdjustment(
          api.writer,
          writeRequest(officer, book.tenantId),
          requested.adjustment.id,
          'approve',
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      const approved = await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        requested.adjustment.id,
        'approve',
        later,
      );
      expect(approved.adjustment).toMatchObject({ status: 'approved', decidedBy: approver });
      expect(approved.adjustment.journalEntryId).not.toBeNull();

      const after = await readRun(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        run.id,
      );
      expect(after).toMatchObject({ openItemCount: 0, clearingBalanceMinor: '0' });
      const closed = await closeRun(api.writer, writeRequest(approver, book.tenantId), run.id);
      expect(closed.run.status).toBe('closed');
    });

    it('lists a mismatch and a payment the statement does not show, and never matches them', async () => {
      const book = await newBook();
      const short = await payment(book, '100000');
      const absent = await payment(book, '30000');
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: short, amountMinor: '99999' },
      ]);
      expect(run.matchedCount).toBe(0);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      expect(page.items.map((item) => [item.kind, item.differenceMinor]).sort()).toEqual([
        ['charge_mismatch', '-1'],
        ['payment_not_on_statement', '-30000'],
      ]);
      void absent;
    });

    it('reports the open items of a posted run in the unmatched-reconciliation report (M2-8, CMS-FIN-06)', async () => {
      const book = await newBook();
      const short = await payment(book, '100000');
      await payment(book, '30000');
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: short, amountMinor: '99999' },
      ]);
      const period = { periodFrom: DAY, periodTo: DAY };
      const caller = { personId: officer, tenantIds: [book.tenantId] };
      // A proposed run is not reported.
      expect(
        (await readReport(api.writer, caller, book.tenantId, 'unmatched_reconciliation', period))
          .rows,
      ).toEqual([]);
      await post(book, run.id);
      const report = await readReport(
        api.writer,
        caller,
        book.tenantId,
        'unmatched_reconciliation',
        period,
      );
      expect(report.rows).toEqual([
        [book.accountId, XTS, 'charge_mismatch', '1', '1', 'provider_holds_less'],
        [book.accountId, XTS, 'payment_not_on_statement', '1', '30000', 'provider_holds_less'],
      ]);
      // The query reads one row past its cap (M2-8): a cap of 0 is refused.
      await expect(
        asApi(officer, [book.tenantId], (tx) =>
          computeReport(tx, book.tenantId, 'unmatched_reconciliation', period, 0),
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.report_too_large' } });
      // Another book sees none of it (TEN-01).
      const other = await newBook();
      expect(
        (
          await readReport(
            api.writer,
            { personId: officer, tenantIds: [other.tenantId] },
            book.tenantId,
            'unmatched_reconciliation',
            period,
          )
        ).rows,
      ).toEqual([]);
    });

    it('reverses an approved adjustment with a reversal adjustment, reopening its item', async () => {
      const book = await newBook();
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: 'fake_pi_unrecorded_2', amountMinor: '700' },
      ]);
      await post(book, run.id);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      const itemId = page.items[0]!.id;
      const original = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        { itemId, amountMinor: '700', reasonCode: 'unrecorded_payment' },
      );
      await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        original.adjustment.id,
        'approve',
        later,
      );
      // An edit-style change of the approved adjustment is refused.
      const edit = await failureOf(
        asApi(officer, [book.tenantId], (tx) =>
          tx.execute(
            sql`UPDATE finance.reconciliation_adjustments SET status = 'rejected'
                 WHERE id = ${original.adjustment.id}::uuid`,
          ),
        ),
      );
      expect(edit.message).toContain('finance.adjustment_decided');

      const reversal = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        {
          itemId,
          amountMinor: '-700',
          reasonCode: 'correction',
          reversesAdjustmentId: original.adjustment.id,
        },
      );
      // A rejected reversal leaves the correction open for a new request.
      await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        reversal.adjustment.id,
        'reject',
        later,
      );
      const again = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        {
          itemId,
          amountMinor: '-700',
          reasonCode: 'correction',
          reversesAdjustmentId: original.adjustment.id,
        },
      );
      const done = await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        again.adjustment.id,
        'approve',
        later,
      );
      expect(done.adjustment.journalEntryId).not.toBeNull();
      expect(
        await count(
          sql`SELECT count(*) AS n FROM finance.journal_entries e
               WHERE e.tenant_id = ${book.tenantId}::uuid
                 AND e.id = ${done.adjustment.journalEntryId}::uuid AND e.kind = 'reversal'`,
          book.tenantId,
        ),
      ).toBe(1);
      const run2 = await readRun(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        run.id,
      );
      expect(run2.openItemCount).toBe(1);
    });

    it('supersedes a proposal when the matching runs again before posting', async () => {
      const book = await newBook();
      const { statement, run } = await proposed(book, [
        { kind: 'fee', providerRef: 'fake_fee_3', amountMinor: '10' },
      ]);
      const again = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        statement.id,
      );
      expect(again.run.id).not.toBe(run.id);
      const first = await readRun(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        run.id,
      );
      expect(first.status).toBe('superseded');
      await post(book, again.run.id);
      await expect(
        runReconciliation(api.writer, writeRequest(officer, book.tenantId), statement.id),
      ).rejects.toMatchObject({ response: { code: 'finance.run_exists' } });
    });
  });

  describe('the other missing-payment case and money-only settlement (domain review)', () => {
    it('raises the alert when a recorded payment is missing from a statement with a payout (FINF-05)', async () => {
      const book = await newBook();
      const shown = await payment(book, '100000');
      // Recorded by the webhook, absent from the provider's statement.
      await payment(book, '30000');
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: shown, amountMinor: '100000' },
        { kind: 'payout', providerRef: 'fake_po_m1', amountMinor: '100000' },
      ]);
      alerts.length = 0;
      const posted = await post(book, run.id);
      expect(posted.run).toMatchObject({ outOfBalance: true, clearingBalanceMinor: '30000' });
      expect(alerts).toEqual([
        expect.objectContaining({ code: 'reconciliation-out-of-balance', subject: run.id }),
      ]);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      expect(page.items).toEqual([
        expect.objectContaining({ kind: 'payment_not_on_statement', differenceMinor: '-30000' }),
      ]);
      // A run-level adjustment that leaves the item open: clearing nets to
      // zero but the item still blocks the close; then the money is wrong
      // the other way and clearing blocks it.
      const runLevel = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        { amountMinor: '-30000', reasonCode: 'missing_from_statement' },
      );
      await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        runLevel.adjustment.id,
        'approve',
        later,
      );
      await expect(
        closeRun(api.writer, writeRequest(approver, book.tenantId), run.id),
      ).rejects.toMatchObject({ response: { code: 'finance.run_items_open' } });
      const settle = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        { itemId: page.items[0]!.id, amountMinor: '-30000', reasonCode: 'missing_from_statement' },
      );
      await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        settle.adjustment.id,
        'approve',
        later,
      );
      await expect(
        closeRun(api.writer, writeRequest(approver, book.tenantId), run.id),
      ).rejects.toMatchObject({ response: { code: 'finance.clearing_not_zero' } });
    });

    it('queues a payment whose webhook came after its own statement was posted (FINF-05)', async () => {
      const book = await newBook('2027-01-09');
      // The provider's statement for the payment day, posted before the
      // webhook arrived: the charge is not found then.
      const early = await imported(
        book,
        statementBytes(book, [], { start: '2027-01-09', end: '2027-01-10' }),
      );
      const earlyRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        early.statement.id,
      );
      await post(book, earlyRun.run.id);
      await payment(book, '4200');
      const next = await imported(
        book,
        statementBytes(book, [], { start: '2027-01-11', end: '2027-01-12' }),
      );
      const nextRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        next.statement.id,
      );
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: nextRun.run.id, status: 'open', limit: 50 },
      );
      expect(page.items).toEqual([
        expect.objectContaining({ kind: 'payment_recorded_late', differenceMinor: '-4200' }),
      ]);
    });

    it('compares a relisted charge with its earlier mismatch, never counting it twice (FINF-05)', async () => {
      const book = await newBook('2027-01-09');
      const ref = await payment(book, '100000');
      // Statement 1 lists the payment a day early: a mismatch, posted.
      const first = await imported(
        book,
        statementBytes(
          book,
          [{ kind: 'charge', providerRef: ref, amountMinor: '100000', bookedOn: '2027-01-09' }],
          { start: '2027-01-09', end: '2027-01-09' },
        ),
      );
      const firstRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        first.statement.id,
      );
      await post(book, firstRun.run.id);
      // Statement 2 lists it again, 250 more: only the change is new money.
      const second = await imported(
        book,
        statementBytes(book, [{ kind: 'charge', providerRef: ref, amountMinor: '100250' }]),
      );
      const secondRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        second.statement.id,
      );
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: secondRun.run.id, status: 'open', limit: 50 },
      );
      expect(page.items).toEqual([
        expect.objectContaining({ kind: 'charge_already_reconciled', differenceMinor: '250' }),
      ]);
    });

    it('compares a third listing with the latest one, never counting a change twice (FINF-05)', async () => {
      const book = await newBook('2027-01-09');
      const ref = await payment(book, '100000');
      // Each statement covers one day and its run settles before the next.
      const listOn = async (day: string, lines: readonly Line[]) => {
        const statement = await imported(
          book,
          statementBytes(
            book,
            lines.map((line) => ({ ...line, bookedOn: day })),
            { start: day, end: day },
          ),
        );
        const run = await runReconciliation(
          api.writer,
          writeRequest(officer, book.tenantId),
          statement.statement.id,
        );
        await post(book, run.run.id);
        const page = await listItems(
          api.writer,
          { personId: officer, tenantIds: [book.tenantId] },
          book.tenantId,
          { runId: run.run.id, status: 'open', limit: 50 },
        );
        for (const item of page.items) {
          const reasonCode =
            item.differenceMinor === '0'
              ? ('date_difference' as const)
              : ('provider_error' as const);
          const requested = await requestAdjustment(
            api.writer,
            writeRequest(officer, book.tenantId),
            run.run.id,
            { itemId: item.id, amountMinor: item.differenceMinor, reasonCode },
          );
          await decideAdjustment(
            api.writer,
            writeRequest(approver, book.tenantId),
            requested.adjustment.id,
            'approve',
            later,
          );
        }
        return page.items.map((item) => `${item.kind}:${item.differenceMinor}`);
      };
      // Day 9: the payment on the wrong day, the fee at 25.
      expect(
        await listOn('2027-01-09', [
          { kind: 'charge', providerRef: ref, amountMinor: '100000' },
          { kind: 'fee', providerRef: 'fake_fee_x', amountMinor: '25' },
        ]),
      ).toEqual(['charge_mismatch:0']);
      // Day 10: both changed: only the changes are money.
      expect(
        await listOn('2027-01-10', [
          { kind: 'charge', providerRef: ref, amountMinor: '100250' },
          { kind: 'fee', providerRef: 'fake_fee_x', amountMinor: '30' },
        ]),
      ).toEqual(['charge_already_reconciled:250', 'line_already_reconciled:-5']);
      // Day 11: listed again unchanged: compared with day 10, no money.
      expect(
        await listOn('2027-01-11', [
          { kind: 'charge', providerRef: ref, amountMinor: '100250' },
          { kind: 'fee', providerRef: 'fake_fee_x', amountMinor: '30' },
        ]),
      ).toEqual(['charge_already_reconciled:0', 'line_already_reconciled:0']);
    });

    it('counts a held payment once when the provider lists it twice (FINF-05)', async () => {
      const book = await newBook();
      const ref = await payment(book, '6000');
      // Statement 1 (the payment day) does not list it: held as missing.
      const first = await imported(book, statementBytes(book, []));
      const firstRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        first.statement.id,
      );
      await post(book, firstRun.run.id);
      const listOn = async (day: string): Promise<string[]> => {
        const statement = await imported(
          book,
          statementBytes(book, [{ kind: 'charge', providerRef: ref, amountMinor: '6000' }], {
            start: day,
            end: day,
          }),
        );
        const run = await runReconciliation(
          api.writer,
          writeRequest(officer, book.tenantId),
          statement.statement.id,
        );
        const page = await listItems(
          api.writer,
          { personId: officer, tenantIds: [book.tenantId] },
          book.tenantId,
          { runId: run.run.id, status: 'open', limit: 50 },
        );
        await post(book, run.run.id);
        return page.items.map((item) => `${item.kind}:${item.differenceMinor}`);
      };
      // Listed for the first time: the provider shows the money now.
      expect(await listOn('2027-01-11')).toEqual(['charge_already_reconciled:6000']);
      // Listed again (another day): compared with that listing, no new money.
      expect(await listOn('2027-01-12')).toEqual(['charge_already_reconciled:0']);
    });

    it('reconciles the statements of an account in strict sequence from its cutoff (FINF-05)', async () => {
      const book = await newBook();
      const early = await proposed(book, [
        { kind: 'fee', providerRef: 'fake_fee_o1', amountMinor: '1', bookedOn: DAY },
      ]);
      // A gap after the previous statement, or days before the cutoff: refused.
      for (const day of ['2027-01-12', '2027-01-05']) {
        await expect(
          imported(book, statementBytes(book, [], { start: day, end: day })),
        ).rejects.toMatchObject({ response: { code: 'finance.statement_not_contiguous' } });
      }
      const next = await imported(
        book,
        statementBytes(book, [{ kind: 'fee', providerRef: 'fake_fee_o2', amountMinor: '1' }], {
          start: '2027-01-11',
          end: '2027-01-11',
        }),
      );
      // Two runs never wait side by side: the next one waits for the posting.
      await expect(
        runReconciliation(api.writer, writeRequest(officer, book.tenantId), next.statement.id),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_out_of_order' } });
      await post(book, early.run.id);
      const nextRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        next.statement.id,
      );
      expect((await post(book, nextRun.run.id)).run.status).toBe('posted');
    });

    it('lists a payment dated before the cutoff whose webhook came after the first run (FINF-05)', async () => {
      const book = await newBook();
      const first = await proposed(book, []);
      await post(book, first.run.id);
      // Captured on the 9th (before the cutoff, the 10th), recorded only now.
      await payment(book, '7000', new Date('2027-01-09T12:00:00Z'));
      const next = await imported(
        book,
        statementBytes(book, [], { start: '2027-01-11', end: '2027-01-11' }),
      );
      const run = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        next.statement.id,
      );
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.run.id, status: 'open', limit: 50 },
      );
      expect(page.items).toEqual([
        expect.objectContaining({ kind: 'opening_payment', differenceMinor: '-7000' }),
      ]);
    });

    it('decides the opening cutoff with two people, never after the account`s first payment (FINF-05)', async () => {
      const other = await newBookWithoutCutoff();
      // No statement before a cutoff is approved.
      await expect(imported(other, statementBytes(other, []))).rejects.toMatchObject({
        response: { code: 'finance.opening_cutoff_required' },
      });
      await expect(
        requestOpening(
          api.writer,
          writeRequest(officer, other.tenantId),
          other.accountId,
          { cutoffDate: '2027-02-01' },
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.opening_cutoff_future' } });
      await payment(other, '500');
      // The account's first payment is on the 10th: a cutoff after it is refused.
      await expect(
        requestOpening(
          api.writer,
          writeRequest(officer, other.tenantId),
          other.accountId,
          { cutoffDate: '2027-01-11' },
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.opening_cutoff_after_payments' } });
      const requested = await requestOpening(
        api.writer,
        writeRequest(officer, other.tenantId),
        other.accountId,
        { cutoffDate: DAY },
        later,
      );
      await expect(
        decideOpening(
          api.writer,
          writeRequest(officer, other.tenantId),
          requested.opening.id,
          'approve',
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      await decideOpening(
        api.writer,
        writeRequest(approver, other.tenantId),
        requested.opening.id,
        'approve',
      );
      await expect(
        requestOpening(
          api.writer,
          writeRequest(officer, other.tenantId),
          other.accountId,
          { cutoffDate: '2027-01-05' },
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.opening_cutoff_set' } });
    });

    it('refuses a zero adjustment for an item with a money difference (FINF-05)', async () => {
      const book = await newBook();
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: 'fake_pi_zero_1', amountMinor: '900' },
      ]);
      await post(book, run.id);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      for (const reasonCode of ['date_difference', 'provider_error'] as const) {
        await expect(
          requestAdjustment(api.writer, writeRequest(officer, book.tenantId), run.id, {
            itemId: page.items[0]!.id,
            amountMinor: '0',
            reasonCode,
          }),
        ).rejects.toMatchObject({ response: { code: 'finance.adjustment_invalid' } });
      }
    });

    it('settles an item only with exactly its difference, shown to the approver (FINF-05)', async () => {
      const book = await newBook();
      const { run } = await proposed(book, [
        { kind: 'charge', providerRef: 'fake_pi_exact_1', amountMinor: '1500' },
      ]);
      await post(book, run.id);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.id, status: 'open', limit: 50 },
      );
      const itemId = page.items[0]!.id;
      // No partial or arbitrary amounts: one minor unit off, half, the wrong sign.
      for (const amountMinor of ['1499', '1501', '750', '-1500']) {
        await expect(
          requestAdjustment(api.writer, writeRequest(officer, book.tenantId), run.id, {
            itemId,
            amountMinor,
            reasonCode: 'unrecorded_payment',
          }),
        ).rejects.toMatchObject({ response: { code: 'finance.adjustment_invalid' } });
      }
      const exact = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.id,
        { itemId, amountMinor: '1500', reasonCode: 'unrecorded_payment' },
      );
      expect(exact.adjustment).toMatchObject({
        amountMinor: '1500',
        itemDifferenceMinor: '1500',
        status: 'requested',
      });
    });

    it('refuses the statement importer as decider of an adjustment (D16)', async () => {
      const book = await newBook();
      const importer = randomUUID();
      const statement = await imported(
        book,
        statementBytes(book, [{ kind: 'charge', providerRef: 'fake_pi_imp_1', amountMinor: '80' }]),
        importer,
      );
      const run = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        statement.statement.id,
      );
      await post(book, run.run.id);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: run.run.id, status: 'open', limit: 50 },
      );
      const requested = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        run.run.id,
        { itemId: page.items[0]!.id, amountMinor: '80', reasonCode: 'unrecorded_payment' },
      );
      await expect(
        decideAdjustment(
          api.writer,
          writeRequest(importer, book.tenantId),
          requested.adjustment.id,
          'approve',
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      const approved = await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        requested.adjustment.id,
        'approve',
        later,
      );
      expect(approved.adjustment.status).toBe('approved');
    });

    it('never queues again a payment a posted run of another statement holds as an item', async () => {
      const book = await newBook('2027-01-09');
      const ref = await payment(book, '100000');
      // The provider booked it the day before the payment date: a mismatch.
      const first = await imported(
        book,
        statementBytes(
          book,
          [{ kind: 'charge', providerRef: ref, amountMinor: '100000', bookedOn: '2027-01-09' }],
          { start: '2027-01-09', end: '2027-01-09' },
        ),
      );
      const firstRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        first.statement.id,
      );
      await post(book, firstRun.run.id);
      const second = await imported(book, statementBytes(book, []));
      const secondRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        second.statement.id,
      );
      expect(secondRun.run.openItemCount).toBe(0);
    });
  });

  describe('voiding a wrong statement (task 32 security review)', () => {
    it('voids a wrong statement with two people, then imports the corrected one for the same days', async () => {
      const book = await newBook('2027-01-11');
      const importer = randomUUID();
      const wrong = await imported(
        book,
        statementBytes(
          book,
          [{ kind: 'fee', providerRef: 'fake_fee_v1', amountMinor: '99' }],
          {
            start: '2027-01-11',
            end: '2027-01-12',
          },
          'stmt_example_void',
        ),
        importer,
      );
      await runReconciliation(api.writer, writeRequest(officer, book.tenantId), wrong.statement.id);
      const requested = await requestStatementVoid(
        api.writer,
        writeRequest(officer, book.tenantId),
        wrong.statement.id,
        { reasonCode: 'wrong_file' },
      );
      // Neither the requester nor the importer approves the void (D16).
      for (const person of [officer, importer]) {
        await expect(
          decideStatementVoid(
            api.writer,
            writeRequest(person, book.tenantId),
            requested.statementVoid.id,
            'approve',
          ),
        ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      }
      const approved = await decideStatementVoid(
        api.writer,
        writeRequest(approver, book.tenantId),
        requested.statementVoid.id,
        'approve',
      );
      expect(approved.statementVoid).toMatchObject({ status: 'approved', decidedBy: approver });
      const corrected = await imported(
        book,
        statementBytes(
          book,
          [{ kind: 'fee', providerRef: 'fake_fee_v1', amountMinor: '9' }],
          {
            start: '2027-01-11',
            end: '2027-01-12',
          },
          'stmt_example_void',
        ),
      );
      expect(corrected.statement).toMatchObject({ status: 'active', liveRunId: null });
      expect(corrected.statement.id).not.toBe(wrong.statement.id);
      // The voided statement is never reconciled again.
      await expect(
        runReconciliation(api.writer, writeRequest(officer, book.tenantId), wrong.statement.id),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_voided' } });
    });

    it('refuses to post while a void is pending, and a rejection always goes through', async () => {
      const book = await newBook();
      const { statement, run } = await proposed(book, [
        { kind: 'fee', providerRef: 'fake_fee_v3', amountMinor: '5' },
      ]);
      const requested = await requestStatementVoid(
        api.writer,
        writeRequest(officer, book.tenantId),
        statement.id,
        { reasonCode: 'wrong_file' },
      );
      await expect(post(book, run.id)).rejects.toMatchObject({
        response: { code: 'finance.statement_void_pending' },
      });
      const rejected = await decideStatementVoid(
        api.writer,
        writeRequest(approver, book.tenantId),
        requested.statementVoid.id,
        'reject',
      );
      expect(rejected.statementVoid.status).toBe('rejected');
      const posted = await post(book, run.id);
      expect(posted.run.status).toBe('posted');
    });

    it('never voids a statement that a posted run holds', async () => {
      const book = await newBook();
      const { statement, run } = await proposed(book, [
        { kind: 'fee', providerRef: 'fake_fee_v2', amountMinor: '5' },
      ]);
      await post(book, run.id);
      await expect(
        requestStatementVoid(api.writer, writeRequest(officer, book.tenantId), statement.id, {
          reasonCode: 'wrong_period',
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_not_voidable' } });
    });

    it('refuses a statement whose last day has not ended in the book zone', async () => {
      const book = await newBook('2027-01-19');
      for (const end of ['2027-01-20', '2027-01-25']) {
        await expect(
          imported(book, statementBytes(book, [], { start: '2027-01-19', end })),
        ).rejects.toMatchObject({ response: { code: 'finance.statement_period_future' } });
      }
    });
  });

  describe('two people (D16, CMS-FIN-03)', () => {
    it('refuses the requester and the importer as poster', async () => {
      const book = await newBook();
      const importer = randomUUID();
      const statement = await imported(
        book,
        statementBytes(book, [{ kind: 'fee', providerRef: 'fake_fee_4', amountMinor: '10' }]),
        importer,
      );
      const run = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        statement.statement.id,
      );
      for (const person of [officer, importer]) {
        await expect(post(book, run.run.id, person)).rejects.toMatchObject({
          response: { code: 'finance.self_approval' },
        });
      }
    });

    it('refuses the requester and the importer as closer', async () => {
      const book = await newBook();
      const importer = randomUUID();
      const statement = await imported(
        book,
        statementBytes(book, [{ kind: 'fee', providerRef: 'fake_fee_5', amountMinor: '10' }]),
        importer,
      );
      const run = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        statement.statement.id,
      );
      await post(book, run.run.id);
      for (const person of [officer, importer]) {
        await expect(
          closeRun(api.writer, writeRequest(person, book.tenantId), run.run.id),
        ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      }
      const closed = await closeRun(api.writer, writeRequest(approver, book.tenantId), run.run.id);
      expect(closed.run.status).toBe('closed');
    });
  });

  describe('no double posting (task 32 security review)', () => {
    it('refuses a statement whose days overlap another of the account', async () => {
      const book = await newBook('2027-01-01');
      await imported(book, statementBytes(book, [], { start: '2027-01-01', end: '2027-01-10' }));
      await expect(
        imported(book, statementBytes(book, [], { start: '2027-01-10', end: '2027-01-15' })),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_period_overlap' } });
    });

    it('queues a fee or payout another posted run already posted, and the guard refuses a direct repost', async () => {
      const book = await newBook('2027-01-02');
      const lines: Line[] = [
        { kind: 'fee', providerRef: 'fake_fee_dup', amountMinor: '25', bookedOn: '2027-01-02' },
        { kind: 'payout', providerRef: 'fake_po_dup', amountMinor: '75', bookedOn: '2027-01-02' },
      ];
      const first = await imported(
        book,
        statementBytes(book, lines, { start: '2027-01-02', end: '2027-01-02' }),
      );
      const firstRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        first.statement.id,
      );
      await post(book, firstRun.run.id);

      const again = lines.map((line) => ({ ...line, bookedOn: '2027-01-03' }));
      const second = await imported(
        book,
        statementBytes(book, again, { start: '2027-01-03', end: '2027-01-03' }),
      );
      const secondRun = await runReconciliation(
        api.writer,
        writeRequest(officer, book.tenantId),
        second.statement.id,
      );
      expect(secondRun.run.matchedCount).toBe(0);
      const page = await listItems(
        api.writer,
        { personId: officer, tenantIds: [book.tenantId] },
        book.tenantId,
        { runId: secondRun.run.id, status: 'open', limit: 50 },
      );
      expect(page.items.map((item) => item.kind)).toEqual([
        'line_already_reconciled',
        'line_already_reconciled',
      ]);
      // A duplicate listing carries no money difference.
      expect(page.items.map((item) => item.differenceMinor)).toEqual(['0', '0']);
      await post(book, secondRun.run.id);
      // Same amount on a later day: a duplicate listing, settled without money.
      const duplicate = await requestAdjustment(
        api.writer,
        writeRequest(officer, book.tenantId),
        secondRun.run.id,
        { itemId: page.items[0]!.id, amountMinor: '0', reasonCode: 'duplicate_listing' },
      );
      const settled = await decideAdjustment(
        api.writer,
        writeRequest(approver, book.tenantId),
        duplicate.adjustment.id,
        'approve',
        later,
      );
      expect(settled.adjustment).toMatchObject({ status: 'approved', journalEntryId: null });
      expect(
        await count(
          sql`SELECT count(*) AS n FROM finance.journal_entries e
               WHERE e.tenant_id = ${book.tenantId}::uuid
                 AND e.source_type = 'finance.reconciliation_match'`,
          book.tenantId,
        ),
      ).toBe(2);

      // A third statement written as if the matching had matched the lines:
      // the guard refuses to post them again.
      const third = await imported(
        book,
        statementBytes(
          book,
          lines.map((line) => ({ ...line, bookedOn: '2027-01-04' })),
          { start: '2027-01-04', end: '2027-01-04' },
        ),
      );
      const forced = await asApi(officer, [book.tenantId], async (tx) => {
        const run = await tx.execute<{ id: string }>(
          sql`INSERT INTO finance.reconciliation_runs (tenant_id, statement_id, provider_account_id,
                                                       currency)
              VALUES (${book.tenantId}::uuid, ${third.statement.id}::uuid,
                      ${book.accountId}::uuid, ${XTS})
              RETURNING id::text AS id`,
        );
        const runId = run.rows[0]!.id;
        await tx.execute(
          sql`INSERT INTO finance.reconciliation_matches (tenant_id, run_id, statement_id, line_no,
                                                          matched_type)
              VALUES (${book.tenantId}::uuid, ${runId}::uuid, ${third.statement.id}::uuid, 1, 'fee'),
                     (${book.tenantId}::uuid, ${runId}::uuid, ${third.statement.id}::uuid, 2,
                      'payout')`,
        );
        return runId;
      });
      await expect(post(book, forced)).rejects.toMatchObject({
        response: { code: 'finance.line_already_reconciled' },
      });
    });
  });

  describe('import (task 32 "Done when"; FINF-04)', () => {
    it('imports the same file twice as one statement, and refuses another file with its reference', async () => {
      const book = await newBook();
      const bytes = statementBytes(
        book,
        [{ kind: 'fee', providerRef: 'fake_fee_6', amountMinor: '10' }],
        { start: DAY, end: DAY },
        'stmt_example_same',
      );
      const first = await imported(book, bytes);
      const second = await imported(book, bytes);
      expect(first.existing).toBe(false);
      expect(second.existing).toBe(true);
      expect(second.statement.id).toBe(first.statement.id);
      expect(
        await count(
          sql`SELECT count(*) AS n FROM finance.provider_statements s
               WHERE s.tenant_id = ${book.tenantId}::uuid`,
          book.tenantId,
        ),
      ).toBe(1);
      await expect(
        imported(
          book,
          statementBytes(
            book,
            [{ kind: 'fee', providerRef: 'fake_fee_7', amountMinor: '11' }],
            { start: '2027-01-15', end: '2027-01-15' },
            'stmt_example_same',
          ),
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_conflict' } });
    });

    it('refuses an import above the row cap and stores nothing', async () => {
      const book = await newBook();
      const lines = Array.from({ length: MAX_STATEMENT_LINES + 1 }, (_, index) => ({
        kind: 'fee' as const,
        providerRef: `fake_fee_cap_${index}`,
        amountMinor: '1',
      }));
      await expect(imported(book, statementBytes(book, lines))).rejects.toMatchObject({
        response: { code: 'finance.statement_too_many_rows' },
      });
      expect(
        await count(
          sql`SELECT count(*) AS n FROM finance.provider_statements s
               WHERE s.tenant_id = ${book.tenantId}::uuid`,
          book.tenantId,
        ),
      ).toBe(0);
    });

    it('refuses a cell that starts with =, +, - or @', async () => {
      const book = await newBook();
      for (const start of ['=', '+', '-', '@']) {
        const bytes = new TextEncoder().encode(
          [
            'ivu-fake-statement-v1',
            'statement_ref,account_ref,currency,period_start,period_end',
            `stmt_example_f,${book.accountRef},${XTS},${DAY},${DAY}`,
            'line_no,kind,provider_ref,amount_minor,booked_on',
            `1,fee,${start}SUM(A1),10,${DAY}`,
          ].join('\n'),
        );
        await expect(imported(book, bytes)).rejects.toMatchObject({
          response: { code: 'finance.statement_formula_cell' },
        });
      }
    });

    it('never parses a file that is not yet checked, nor one of another book', async () => {
      const book = await newBook();
      const other = await newBook();
      const bytes = statementBytes(book, []);
      const pending = await statementFile(book, bytes, 'uploaded');
      await expect(
        importStatement(
          api.writer,
          storage,
          parser,
          writeRequest(officer, book.tenantId),
          { providerAccountId: book.accountId, fileId: pending },
          later,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.statement_file_not_available' } });
      const foreign = await statementFile(other, bytes);
      await expect(
        importStatement(
          api.writer,
          storage,
          parser,
          writeRequest(officer, book.tenantId),
          { providerAccountId: book.accountId, fileId: foreign },
          later,
        ),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('refuses a statement of another provider account', async () => {
      const book = await newBook();
      const other = await newBook();
      await expect(imported(book, statementBytes(other, []))).rejects.toMatchObject({
        response: { code: 'finance.statement_account_mismatch' },
      });
    });
  });

  describe('database guards (D6, D8)', () => {
    it('refuses a line added after its statement and any change of a line', async () => {
      const book = await newBook();
      const statement = await imported(
        book,
        statementBytes(book, [{ kind: 'fee', providerRef: 'fake_fee_8', amountMinor: '10' }]),
      );
      const late = await failureOf(
        asApi(officer, [book.tenantId], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.statement_lines (tenant_id, statement_id, line_no, kind,
                                                     provider_ref, amount_minor, currency, booked_on)
                VALUES (${book.tenantId}::uuid, ${statement.statement.id}::uuid, 2, 'fee',
                        'fake_fee_9', 10, ${XTS}, ${DAY}::date)`,
          ),
        ),
      );
      expect(late.message).toContain('finance.statement_sealed');
      const edit = await failureOf(
        asApi(officer, [book.tenantId], (tx) =>
          tx.execute(
            sql`UPDATE finance.statement_lines SET amount_minor = 1
                 WHERE statement_id = ${statement.statement.id}::uuid`,
          ),
        ),
      );
      expect(edit.code).toBe('42501');
    });

    it('refuses a charge matched to a payment that is not exactly its own', async () => {
      const book = await newBook();
      const ref = await payment(book, '100000');
      const statement = await imported(
        book,
        statementBytes(book, [{ kind: 'charge', providerRef: ref, amountMinor: '100001' }]),
      );
      const failure = await failureOf(
        asApi(officer, [book.tenantId], async (tx) => {
          const run = await tx.execute<{ id: string }>(
            sql`INSERT INTO finance.reconciliation_runs (tenant_id, statement_id,
                                                         provider_account_id, currency)
                VALUES (${book.tenantId}::uuid, ${statement.statement.id}::uuid,
                        ${book.accountId}::uuid, ${XTS})
                RETURNING id::text AS id`,
          );
          await tx.execute(
            sql`INSERT INTO finance.reconciliation_matches (tenant_id, run_id, statement_id,
                                                            line_no, matched_type, payment_id)
                SELECT ${book.tenantId}::uuid, ${run.rows[0]!.id}::uuid,
                       ${statement.statement.id}::uuid, 1, 'payment', p.id
                  FROM finance.payments p
                 WHERE p.tenant_id = ${book.tenantId}::uuid AND p.provider_payment_ref = ${ref}`,
          );
        }),
      );
      expect(failure.message).toContain('finance.match_inexact');
    });

    it('keeps reconciliation rows inside their tenant for every login role (TEN-01)', async () => {
      const books: Book[] = [];
      for (let index = 0; index < 2; index += 1) {
        const book = await newBook();
        const { run } = await proposed(book, [
          { kind: 'charge', providerRef: `fake_pi_tenant_${index}`, amountMinor: '5' },
          { kind: 'fee', providerRef: `fake_fee_tenant_${index}`, amountMinor: '1' },
        ]);
        await post(book, run.id);
        const page = await listItems(
          api.writer,
          { personId: officer, tenantIds: [book.tenantId] },
          book.tenantId,
          { runId: run.id, status: 'open', limit: 50 },
        );
        await requestAdjustment(api.writer, writeRequest(officer, book.tenantId), run.id, {
          itemId: page.items[0]!.id,
          amountMinor: '5',
          reasonCode: 'unrecorded_payment',
        });
        books.push(book);
      }
      const probes: [string, string][] = [
        ['finance.provider_statements', 'line_count'],
        ['finance.statement_lines', 'amount_minor'],
        ['finance.reconciliation_runs', 'status'],
        ['finance.reconciliation_matches', 'matched_type'],
        ['finance.reconciliation_items', 'difference_minor'],
        ['finance.reconciliation_adjustments', 'status'],
      ];
      const violations: string[] = [];
      for (const [table, updateColumn] of probes) {
        violations.push(
          ...(await checkCrossTenantIsolation({
            database: DB,
            table,
            tenantColumn: 'tenant_id',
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
