import { randomUUID } from 'node:crypto';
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
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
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
import { CsvAccountingExport } from './accounting-export/infrastructure/csv-accounting-export.js';
import {
  createReportExportLink,
  downloadReportExport,
} from './reports/application/report-export-downloads.js';
import { readReportExport } from './reports/application/report-export-rows.js';
import { packageReportExport, requestReportExport } from './reports/application/report-exports.js';
import { computeReport, readReport } from './reports/application/reports.js';
import { decideRefund, requestRefund } from './refunds/application/refunds.js';
import { readDataExport } from '../identity/index.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Pilot financial reports with export controls against the real database
// (Milestone 1 task 66 "Done when"; CMS-FIN-06, TEN-05, OPS-01; AGENTS.md
// section 4 "Money is exact", "Tenant walls"). Report totals equal the
// ledger for the same period; a franchise sees only its own figures; an
// export without the second approval is refused; the CSV is formula-safe;
// every download is audited. Payments arrive through the fake provider's
// signed webhook. The documents' clock is injected (a past day, since only
// ended periods are exported). Tenants, people,
// references and amounts are fake. scratch_reports is used only by this
// file.

const DB = 'scratch_reports';
const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2026-06-10T09:00:00Z');
const now = (): Date => CLOCK;
/** The fixture program authorization (refdata/fixtures/compliance.json). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
const DAY = '2026-06-10';
const YEAR = { periodFrom: '2026-01-01', periodTo: '2026-12-31' } as const;
/** An ended period for exports (only ended days are exported). */
const ENDED = { periodFrom: '2026-01-01', periodTo: '2026-11-30' } as const;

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

interface Book {
  readonly tenantId: string;
  readonly accountRef: string;
}

describe('pilot financial reports with export controls (M1-66, CMS-FIN-06)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now,
  });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let deps: WebhookDeps;
  let runbookA: string;
  let runbookB: string;
  /** hq_finance_officer: reads and exports reports of every book below HQ. */
  let hqOfficer: string;
  /** privacy_officer: the second approver of exports (task 57). */
  let approver: string;
  const feeOfficer = randomUUID();
  const feeApprover = randomUUID();
  let bookA: Book;
  let bookB: Book;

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
    personId: string,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, { tenantIds, personId, scopeAll: false }, work);
  }

  function hqHolder(roleCode: string): Promise<string> {
    return holder(HQ_TENANT_ID, roleCode);
  }

  /** A person with an approved standard grant of `roleCode` on `tenantId` (bootstrap runbook). */
  async function holder(tenantId: string, roleCode: string): Promise<string> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(roleCode));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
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

  async function newBook(): Promise<Book> {
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${randomUUID().slice(0, 6)}`,
    );
    const accountRef = `acct_example_${randomUUID().slice(0, 8)}`;
    await asApi(feeOfficer, [tenantId], (tx) =>
      openAccountingPeriod(tx, { tenantId, periodStart: '2026-01-01', periodEnd: '2026-12-31' }),
    );
    await asApi(feeOfficer, [HQ_TENANT_ID, tenantId], (tx) =>
      openProviderAccount(tx, {
        tenantId,
        provider: 'fake',
        accountRef,
        currency: XTS,
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
    );
    return { tenantId, accountRef };
  }

  /**
   * An issued invoice of `tuition` minor units (due 2026-07-01, or with
   * `plan` two halves due on the issue day and 30 days later), paid in full
   * when `paid` is true or by that many minor units when it is a string.
   */
  async function invoice(
    book: Book,
    tuition: string,
    paid: boolean | string,
    plan = false,
  ): Promise<{ readonly invoiceId: string; readonly student: string }> {
    const student = randomUUID();
    const tenantId = book.tenantId;
    // A book bills only its own students (task 28b).
    await makeTestStudent(DB, { personId: student, tenantId });
    const schedule = await createFeeSchedule(api.writer, writeRequest(feeOfficer, tenantId), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
    });
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      schedule.schedule.id,
      {
        effectiveFrom: '2026-01-01',
        currency: XTS,
        items: [
          {
            code: 'tuition',
            description: 'Example tuition',
            kind: 'tuition',
            amountMinor: tuition,
          },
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
    const drafted = await draftInvoice(api.writer, keyStore, writeRequest(feeOfficer, tenantId), {
      studentPersonId: student,
      feeTenantId: tenantId,
      feeScheduleVersionId: approved.version.id,
      ...(plan
        ? { installmentPlanId: approved.version.installmentPlans[0]!.id }
        : { dueOn: '2026-07-01' }),
      lines: [{ feeItemId: approved.version.items[0]!.id, quantity: 1 }],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    await issueInvoice(
      api.writer,
      writeRequest(feeOfficer, tenantId),
      drafted.invoice.id,
      DAY,
      now,
    );
    if (paid !== false) {
      const amount = paid === true ? tuition : paid;
      const { start } = await startCheckout(
        { db: api.writer, provider },
        { personId: student },
        idem(),
        drafted.invoice.id,
        { amountMinor: amount, disclosureId: DISCLOSURE },
      );
      const { body, headers } = signedFakeWebhook(
        SECRET,
        {
          id: `evt_${randomUUID()}`,
          type: 'checkout.session.completed',
          account: book.accountRef,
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
      expect(await receiveWebhook(deps, 'fake', body, headers)).toBe('posted');
    }
    return { invoiceId: drafted.invoice.id, student };
  }

  /**
   * The period's journal lines handed to the accounting export (task 17's
   * AccountingExport port, the CSV fake): its debits and credits, summed from
   * the exported file itself, the audit export of CMS-FIN-06.
   */
  async function exportedTotals(tenantId: string): Promise<{ debit: string; credit: string }> {
    const lines = await asApi(hqOfficer, [HQ_TENANT_ID, tenantId], async (tx) => {
      const result = await tx.execute<{
        entry_id: string;
        effective_on: string;
        kind: string;
        line_no: number;
        code: string;
        currency: string;
        amount_minor: string;
      }>(
        sql`SELECT e.id::text AS entry_id, e.effective_on::text, e.kind, l.line_no, a.code,
                   a.currency, l.amount_minor::text
              FROM finance.journal_lines l
              JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
              JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
             WHERE l.tenant_id = ${tenantId}::uuid
               AND e.effective_on BETWEEN ${YEAR.periodFrom}::date AND ${YEAR.periodTo}::date
             ORDER BY e.id, l.line_no`,
      );
      return result.rows;
    });
    const accounting = new CsvAccountingExport({ nodeEnv: 'test' });
    await accounting.exportJournal({
      tenantId,
      periodId: randomUUID(),
      lines: lines.map((line) => ({
        entryId: line.entry_id,
        effectiveOn: line.effective_on,
        kind: line.kind,
        lineNo: line.line_no,
        accountCode: line.code,
        currency: line.currency,
        amountMinor: BigInt(line.amount_minor),
      })),
    });
    let debit = 0n;
    let credit = 0n;
    for (const row of accounting.exported[0]!.content.trim().split('\r\n').slice(1)) {
      const amount = BigInt(row.split(',')[6]!);
      if (amount > 0n) debit += amount;
      else credit -= amount;
    }
    return { debit: debit.toString(), credit: credit.toString() };
  }

  async function auditCount(
    tenantId: string,
    targetId: string,
    action: string,
    outcome: string,
  ): Promise<number> {
    const { rows } = await sealer.writerPool.query(
      `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND target_id = $2 AND action = $3
          AND outcome = $4`,
      [tenantId, targetId, action, outcome],
    );
    return rows.length;
  }

  const hq = (book: Book) => ({ personId: hqOfficer, tenantIds: [HQ_TENANT_ID, book.tenantId] });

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
    hqOfficer = await hqHolder('hq_finance_officer');
    approver = await hqHolder('privacy_officer');
    bookA = await newBook();
    bookB = await newBook();
    await invoice(bookA, '100000', true);
    await invoice(bookA, '40000', false);
    await invoice(bookB, '70000', true);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close()]);
  });

  describe('reports (CMS-FIN-06)', () => {
    it('gives a trial balance whose totals equal the ledger for the same period', async () => {
      const report = await readReport(api.reader, hq(bookA), bookA.tenantId, 'trial_balance', YEAR);
      expect(report.columns).toEqual([
        'account_code',
        'currency',
        'opening_minor',
        'opening_side',
        'debit_minor',
        'credit_minor',
        'closing_minor',
        'closing_side',
      ]);
      const total = report.rows.find((row) => row[0] === 'total' && row[1] === XTS)!;
      const exported = await exportedTotals(bookA.tenantId);
      expect(total).toEqual([
        'total',
        XTS,
        '0',
        'debit',
        exported.debit,
        exported.credit,
        '0',
        'debit',
      ]);
      // Debits equal credits: 140000 invoiced and 100000 received (each
      // through the student's credit account as well).
      expect(exported.debit).toBe(exported.credit);
      expect(exported.debit).toBe('340000');
      // Per-student accounts are control rows: no student is named.
      expect(report.rows.map((row) => row[0])).toEqual(
        expect.arrayContaining(['ar.student', 'credit.student']),
      );
      expect(report.rows.some((row) => row[0]!.includes(':'))).toBe(false);
      // Every amount is non-negative (its side has its own column).
      expect(report.rows.flat().some((cell) => cell.startsWith('-'))).toBe(false);
    });

    it('ages the receivables, sums the collections and shows deferred revenue', async () => {
      const ageing = await readReport(api.reader, hq(bookA), bookA.tenantId, 'receivables_ageing', {
        periodFrom: '2026-01-01',
        periodTo: '2026-08-12',
      });
      // The unpaid invoice of 40000 is 42 days past its due date.
      expect(ageing.rows).toHaveLength(1);
      expect(ageing.rows[0]!.slice(1)).toEqual([XTS, '0', '0', '40000', '0', '0', '40000']);
      // Its total equals the students' receivable at that day.
      const trial = await readReport(api.reader, hq(bookA), bookA.tenantId, 'trial_balance', {
        periodFrom: '2026-01-01',
        periodTo: '2026-08-12',
      });
      expect(trial.rows.find((row) => row[0] === 'ar.student')!.slice(6)).toEqual([
        '40000',
        'debit',
      ]);
      // Before the invoices' issue day nothing was open.
      const before = await readReport(api.reader, hq(bookA), bookA.tenantId, 'receivables_ageing', {
        periodFrom: '2026-01-01',
        periodTo: '2026-06-09',
      });
      expect(before.rows).toEqual([]);
      const collected = await readReport(
        api.reader,
        hq(bookA),
        bookA.tenantId,
        'invoices_collected',
        YEAR,
      );
      expect(collected.rows).toEqual([[bookA.tenantId, '', XTS, '2', '140000', '100000']]);
      const deferred = await readReport(
        api.reader,
        hq(bookA),
        bookA.tenantId,
        'deferred_revenue',
        YEAR,
      );
      expect(deferred.rows).toEqual([[XTS, '140000', 'credit']]);
      const refunds = await readReport(api.reader, hq(bookA), bookA.tenantId, 'refunds', YEAR);
      expect(refunds.rows).toEqual([]);
      const unmatched = await readReport(
        api.reader,
        hq(bookA),
        bookA.tenantId,
        'unmatched_reconciliation',
        YEAR,
      );
      expect(unmatched.rows).toEqual([]);
    });

    it('ages each installment by its own due date, settling the earliest first (M2-8, CMS-FIN-06)', async () => {
      const bookP = await newBook();
      // Two halves of 50000 due 2026-06-10 and 2026-07-10; the first is paid.
      await invoice(bookP, '100000', '50000', true);
      const period = { periodFrom: '2026-01-01', periodTo: '2026-08-12' };
      const ageing = await readReport(
        api.reader,
        hq(bookP),
        bookP.tenantId,
        'receivables_ageing',
        period,
      );
      // The open half is 33 days late (by the invoice's first due date it
      // would read 63 days).
      expect(ageing.rows).toHaveLength(1);
      expect(ageing.rows[0]!.slice(1)).toEqual([XTS, '0', '0', '50000', '0', '0', '50000']);
      // Its total still equals the students' receivable at that day.
      const trial = await readReport(
        api.reader,
        hq(bookP),
        bookP.tenantId,
        'trial_balance',
        period,
      );
      expect(trial.rows.find((row) => row[0] === 'ar.student')!.slice(6)).toEqual([
        '50000',
        'debit',
      ]);
    });

    it('reads one row past the cap in the reports with rows here and refuses a larger one (M2-8, CMS-FIN-06)', async () => {
      // A cap of 0 makes any row too many: each query must read past it.
      for (const code of [
        'trial_balance',
        'receivables_ageing',
        'invoices_collected',
        'deferred_revenue',
      ] as const) {
        const refusal = await asApi(hqOfficer, [HQ_TENANT_ID, bookA.tenantId], (tx) =>
          computeReport(tx, bookA.tenantId, code, YEAR, 0),
        ).then(
          () => 'computed',
          (error: HttpException) => (error.getResponse() as { code?: string }).code,
        );
        expect([code, refusal]).toEqual([code, 'finance.report_too_large']);
      }
    });

    it('reports a refund from its journal lines and keeps the totals equal to the export', async () => {
      const bookC = await newBook();
      const paid = await invoice(bookC, '50000', true);
      const payment = await asApi(hqOfficer, [HQ_TENANT_ID, bookC.tenantId], async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT p.id::text AS id FROM finance.payments p
               WHERE p.tenant_id = ${bookC.tenantId}::uuid
                 AND p.payer_person_id = ${paid.student}::uuid`,
        );
        return result.rows[0]!.id;
      });
      const officer = await holder(bookC.tenantId, 'finance_officer');
      const refundApprover = await holder(bookC.tenantId, 'finance_approver');
      const requested = await requestRefund(
        api.writer,
        writeRequest(officer, bookC.tenantId),
        payment,
        { amountMinor: '20000', reasonCode: 'program_cancelled' },
      );
      const done = await decideRefund(
        api.writer,
        provider,
        writeRequest(refundApprover, bookC.tenantId),
        requested.refund.id,
        'approve',
        now,
      );
      expect(done.refund.status).toBe('succeeded');
      const refunds = await readReport(api.reader, hq(bookC), bookC.tenantId, 'refunds', YEAR);
      expect(refunds.rows).toEqual([['program_cancelled', XTS, '1', '20000']]);
      // The refunds query reads one row past its cap too (M2-8).
      await expect(
        asApi(hqOfficer, [HQ_TENANT_ID, bookC.tenantId], (tx) =>
          computeReport(tx, bookC.tenantId, 'refunds', YEAR, 0),
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.report_too_large' } });
      const deferred = await readReport(
        api.reader,
        hq(bookC),
        bookC.tenantId,
        'deferred_revenue',
        YEAR,
      );
      expect(deferred.rows).toEqual([[XTS, '30000', 'credit']]);
      const trial = await readReport(api.reader, hq(bookC), bookC.tenantId, 'trial_balance', YEAR);
      const total = trial.rows.find((row) => row[0] === 'total')!;
      const exported = await exportedTotals(bookC.tenantId);
      expect(total.slice(4, 6)).toEqual([exported.debit, exported.credit]);
      expect(trial.rows.find((row) => row[0] === 'provider_clearing.fake')!.slice(6)).toEqual([
        '30000',
        'debit',
      ]);
    });

    it('shows a franchise only its own figures (OPS-01)', async () => {
      // Franchise B's staff asking for book A's report see nothing of it.
      const other = { personId: randomUUID(), tenantIds: [bookB.tenantId] };
      const report = await readReport(api.reader, other, bookA.tenantId, 'trial_balance', YEAR);
      expect(report.rows).toEqual([]);
      const own = await readReport(api.reader, other, bookB.tenantId, 'deferred_revenue', YEAR);
      expect(own.rows).toEqual([[XTS, '70000', 'credit']]);
    });

    it('refuses a period longer than a year', async () => {
      expect(
        await problemOf(
          readReport(api.reader, hq(bookA), bookA.tenantId, 'trial_balance', {
            periodFrom: '2026-01-01',
            periodTo: '2027-01-02',
          }),
        ),
      ).toEqual({ status: 422, code: 'finance.report_period_invalid' });
    });
  });

  describe('exports (TEN-05, task 57)', () => {
    it('refuses an export without the second approval, then packages, links and audits each download', async () => {
      const requested = await requestReportExport(
        api.writer,
        writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]),
        { reportCode: 'trial_balance', ...ENDED },
      );
      expect(requested.reportExport).toMatchObject({ status: 'requested', requestedBy: hqOfficer });
      const exportId = requested.reportExport.id;
      // The second approver sees exactly what is exported: report and period.
      const core = await readDataExport(
        api.reader,
        { personId: approver, tenantIds: [HQ_TENANT_ID] },
        requested.reportExport.dataExportId,
      );
      expect(core).toMatchObject({
        kind: 'finance_report',
        purposeCode: 'pilot_report_trial_balance_20260101_20261130',
        rowCount: requested.reportExport.rowCount,
        status: 'requested',
      });
      const pack = () =>
        packageReportExport(
          api.writer,
          writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]),
          exportId,
        );
      expect(await problemOf(pack())).toEqual({ status: 409, code: 'core.export_not_approved' });
      // No link before the export is ready.
      expect(
        await problemOf(
          createReportExportLink(
            api.writer,
            writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]),
            exportId,
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.report_export_not_ready' });
      // Nothing was put together before the approval.
      const unapproved = await readReportExport(api.reader, hq(bookA), bookA.tenantId, exportId);
      expect(unapproved.status).toBe('requested');

      // The second person approves it (task 57); the requester never can.
      await asApi(approver, [HQ_TENANT_ID], (tx) =>
        tx.execute(
          sql`SELECT core.decide_data_export(${requested.reportExport.dataExportId}::uuid, true)`,
        ),
      );
      const packaged = await pack();
      expect(packaged.reportExport.status).toBe('ready');

      const link = await createReportExportLink(
        api.writer,
        writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]),
        exportId,
      );
      const token = new URL(link.url, 'https://example.invalid').searchParams.get('token')!;
      const file = await downloadReportExport(
        api.writer,
        hq(bookA),
        bookA.tenantId,
        exportId,
        token,
      );
      expect(file.contentType).toBe('text/csv');
      // Formula-safe: every cell is quoted, and no cell starts a formula.
      const cells = file.csv
        .trim()
        .split('\r\n')
        .flatMap((line) => line.split(','));
      expect(cells.every((cell) => cell.startsWith('"') && !/^"[=+\-@]/.test(cell))).toBe(true);
      expect(file.csv.split('\r\n')[0]).toBe(
        '"account_code","currency","opening_minor","opening_side","debit_minor","credit_minor","closing_minor","closing_side"',
      );
      // Single use: the same link again is refused, and both are audited.
      expect(
        await problemOf(
          downloadReportExport(api.writer, hq(bookA), bookA.tenantId, exportId, token),
        ),
      ).toEqual({ status: 404, code: undefined });
      expect(
        await auditCount(bookA.tenantId, exportId, 'finance.report_export.downloaded', 'success'),
      ).toBe(1);
      expect(
        await auditCount(bookA.tenantId, exportId, 'finance.report_export.downloaded', 'denied'),
      ).toBe(1);

      // The window counts from core's release (M2-8): core released 25 hours
      // ago while finance marked the export ready just now (a retried
      // packaging), so finance's own window alone would still allow a link.
      const owner = await connect(MIGRATOR_ROLE, DB);
      try {
        await owner.query('BEGIN');
        await owner.query('ALTER TABLE core.data_exports NO FORCE ROW LEVEL SECURITY');
        await owner.query('ALTER TABLE core.data_exports DISABLE TRIGGER USER');
        const moved = await owner.query(
          `UPDATE core.data_exports SET released_at = now() - interval '25 hours' WHERE id = $1`,
          [requested.reportExport.dataExportId],
        );
        await owner.query('ALTER TABLE core.data_exports ENABLE TRIGGER USER');
        await owner.query('ALTER TABLE core.data_exports FORCE ROW LEVEL SECURITY');
        await owner.query('COMMIT');
        expect(moved.rowCount).toBe(1);
      } finally {
        await owner.end();
      }
      expect(
        await problemOf(
          createReportExportLink(
            api.writer,
            writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]),
            exportId,
          ),
        ),
      ).toEqual({ status: 409, code: 'finance.report_export_link_window_over' });
    });

    it('exports only ended periods and refuses a reused key with another body before core', async () => {
      const request = writeRequest(hqOfficer, bookA.tenantId, [HQ_TENANT_ID, bookA.tenantId]);
      expect(
        await problemOf(
          requestReportExport(api.writer, request, { reportCode: 'refunds', ...YEAR }),
        ),
      ).toEqual({ status: 422, code: 'finance.report_period_not_ended' });
      await requestReportExport(api.writer, request, { reportCode: 'refunds', ...ENDED });
      const reused = {
        ...request,
        idempotency: {
          ...request.idempotency,
          requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: 'other' }),
        },
      };
      expect(
        await problemOf(
          requestReportExport(api.writer, reused, { reportCode: 'deferred_revenue', ...ENDED }),
        ),
      ).toEqual({ status: 422, code: 'idempotency.request_mismatch' });
    });

    it('counts a period as ended only in the book`s own time zone (M2-8, D7)', async () => {
      const bookZ = await newBook();
      // As the table owner, the way a repair would set it (core.tenants, kind G).
      const owner = await connect(MIGRATOR_ROLE, DB);
      try {
        // FORCE binds the owner too: unforced for this one transaction only.
        await owner.query('BEGIN');
        await owner.query('ALTER TABLE core.tenants NO FORCE ROW LEVEL SECURITY');
        const updated = await owner.query(
          `UPDATE core.tenants SET timezone = 'Pacific/Pago_Pago' WHERE id = $1`,
          [bookZ.tenantId],
        );
        await owner.query('ALTER TABLE core.tenants FORCE ROW LEVEL SECURITY');
        await owner.query('COMMIT');
        expect(updated.rowCount).toBe(1);
      } finally {
        await owner.end();
      }
      const request = () => writeRequest(hqOfficer, bookZ.tenantId, [HQ_TENANT_ID, bookZ.tenantId]);
      const body = { reportCode: 'deferred_revenue', ...ENDED } as const;
      // 05:00 UTC on 1 December is still 30 November in Pago Pago (UTC-11).
      const early = () => new Date('2026-12-01T05:00:00Z');
      expect(await problemOf(requestReportExport(api.writer, request(), body, early))).toEqual({
        status: 422,
        code: 'finance.report_period_not_ended',
      });
      // At 12:00 UTC it is 1 December there too: the period has ended.
      const noon = () => new Date('2026-12-01T12:00:00Z');
      const requested = await requestReportExport(api.writer, request(), body, noon);
      expect(requested.reportExport.status).toBe('requested');
    });

    it('never lets anyone but the requester package or download an export', async () => {
      const requested = await requestReportExport(
        api.writer,
        writeRequest(hqOfficer, bookB.tenantId, [HQ_TENANT_ID, bookB.tenantId]),
        { reportCode: 'deferred_revenue', ...ENDED },
      );
      const someoneElse = await hqHolder('hq_finance_officer');
      expect(
        await problemOf(
          packageReportExport(
            api.writer,
            writeRequest(someoneElse, bookB.tenantId, [HQ_TENANT_ID, bookB.tenantId]),
            requested.reportExport.id,
          ),
        ),
      ).toEqual({ status: 404, code: undefined });
    });
  });

  describe('tenant walls (TEN-01)', () => {
    it('keeps report exports and links inside their tenant for every login role', async () => {
      for (const book of [bookA, bookB]) {
        const requested = await requestReportExport(
          api.writer,
          writeRequest(hqOfficer, book.tenantId, [HQ_TENANT_ID, book.tenantId]),
          { reportCode: 'refunds', ...ENDED },
        );
        await asApi(approver, [HQ_TENANT_ID], (tx) =>
          tx.execute(
            sql`SELECT core.decide_data_export(${requested.reportExport.dataExportId}::uuid, true)`,
          ),
        );
        await packageReportExport(
          api.writer,
          writeRequest(hqOfficer, book.tenantId, [HQ_TENANT_ID, book.tenantId]),
          requested.reportExport.id,
        );
        await createReportExportLink(
          api.writer,
          writeRequest(hqOfficer, book.tenantId, [HQ_TENANT_ID, book.tenantId]),
          requested.reportExport.id,
        );
      }
      const violations: string[] = [];
      for (const [table, updateColumn] of [
        ['finance.report_exports', 'status'],
        ['finance.report_export_links', 'used_at'],
      ] as const) {
        violations.push(
          ...(await checkCrossTenantIsolation({
            database: DB,
            table,
            tenantColumn: 'tenant_id',
            own: bookA.tenantId,
            other: bookB.tenantId,
            // Rows are their requester's only (person-bound policies), so the
            // kit's tenant-only probe sees none of its own: no reader check.
            readers: [],
            updateColumn,
          })),
        );
      }
      expect(violations).toEqual([]);
      // The kit's probe has no person, so reads are checked here: the
      // requester in book B's scope sees none of book A's exports or
      // links, and in book A's scope sees them.
      const visible = (tenantIds: readonly string[]) =>
        asApi(hqOfficer, tenantIds, async (tx) => {
          const result = await tx.execute<{ exports: number; links: number }>(
            sql`SELECT (SELECT count(*) FROM finance.report_exports e
                         WHERE e.tenant_id = ${bookA.tenantId}::uuid)::integer AS exports,
                       (SELECT count(*) FROM finance.report_export_links l
                         WHERE l.tenant_id = ${bookA.tenantId}::uuid)::integer AS links`,
          );
          return result.rows[0]!;
        });
      expect(await visible([bookB.tenantId])).toEqual({ exports: 0, links: 0 });
      const own = await visible([bookA.tenantId]);
      expect(own.exports).toBeGreaterThan(0);
      expect(own.links).toBeGreaterThan(0);
    });
  });
});
