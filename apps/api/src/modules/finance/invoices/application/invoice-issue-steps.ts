import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import {
  invoiceTaxes,
  splitInstallments,
  type LineTax,
  type RoundingMode,
  type RoundingScope,
  type TaxableLine,
} from '../../billing/domain/billing.js';
import {
  allocateDocumentNumber,
  postJournalEntry,
} from '../../ledger/application/ledger-writes.js';
import {
  auditFinanceWrite,
  notFound,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { billingAccounts } from './billing-accounts.js';
import type { InvoiceAward } from './invoice-award.js';

// Steps of issuing an invoice (Milestone 1 task 18; database design D6,
// D13; FINF-01, FINF-03). Each step takes the issue transaction: the tax
// rows from the rate versions in force on the issue date, the
// installments, the posting, the gap-free number and the status all commit
// or roll back together.

/** The draft facts an issue needs (the pre-read and the locked read). */
export interface DraftRow extends Record<string, unknown> {
  status: string;
  bill_to_person_id: string;
  currency: string;
  fee_tenant_id: string;
  installment_plan_id: string | null;
  due_on: string | null;
}

/** One line of the draft as the issue prices it. */
export interface LineRow extends Record<string, unknown> {
  line_no: number;
  fee_kind: string;
  amount_minor: string;
  tax_code_id: string | null;
}

interface RateRow extends Record<string, unknown> {
  id: string;
  rate_bp: number;
  rounding_scope: RoundingScope;
  rounding_mode: RoundingMode;
}

/** The invoice number of a series value: INV-<year>-<at least six digits>. */
export function invoiceNumber(year: number, value: bigint): string {
  return `INV-${year}-${value.toString().padStart(6, '0')}`;
}

/**
 * Locks the draft and its awards; refuses an unknown or already issued
 * invoice. Returns the draft and its lines.
 */
export async function lockDraft(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
): Promise<{ readonly invoice: DraftRow; readonly lines: readonly LineRow[] }> {
  const locked = await tx.execute<DraftRow>(
    sql`SELECT i.status, i.bill_to_person_id::text, i.currency, i.fee_tenant_id::text,
               i.installment_plan_id::text, i.due_on::text
          FROM finance.invoices i
         WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid
           FOR UPDATE`,
  );
  const invoice = locked.rows[0];
  if (invoice === undefined) throw notFound();
  if (invoice.status !== 'draft') throw new BillingError('finance.invoice_issued');
  // Lock the draft's awards before any work (id order, no deadlock): a
  // concurrent issue of another invoice with the same award waits here,
  // and the database's issue check then refuses the second use.
  await tx.execute(
    sql`SELECT a.id FROM finance.student_awards a
         WHERE a.tenant_id = ${request.tenantId}::uuid
           AND a.id IN (SELECT l.student_award_id FROM finance.invoice_lines l
                         WHERE l.tenant_id = ${request.tenantId}::uuid
                           AND l.invoice_id = ${invoiceId}::uuid
                           AND l.student_award_id IS NOT NULL)
         ORDER BY a.id
           FOR UPDATE`,
  );
  const lines = await tx.execute<LineRow>(
    sql`SELECT l.line_no, l.fee_kind, l.amount_minor::text, l.tax_code_id::text
          FROM finance.invoice_lines l
         WHERE l.tenant_id = ${request.tenantId}::uuid AND l.invoice_id = ${invoiceId}::uuid
         ORDER BY l.line_no`,
  );
  return { invoice, lines: lines.rows };
}

/**
 * Prices the taxes of the lines with the rate in force on the issue date,
 * per tax code (FINF-03), and inserts them.
 */
export async function insertIssueTaxes(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
  lines: readonly LineRow[],
  issuedOn: string,
): Promise<readonly LineTax[]> {
  const taxable: TaxableLine[] = [];
  for (const line of lines) {
    if (line.tax_code_id === null) continue;
    const rates = await tx.execute<RateRow>(
      sql`SELECT r.id::text, r.rate_bp, r.rounding_scope, r.rounding_mode
            FROM finance.tax_rate_versions r
           WHERE r.tax_code_id = ${line.tax_code_id}::uuid
             AND r.valid_from <= ${issuedOn}::date
             AND (r.valid_to IS NULL OR r.valid_to > ${issuedOn}::date)`,
    );
    const rate = rates.rows[0];
    if (rate === undefined) throw new BillingError('finance.tax_rate_missing');
    taxable.push({
      lineNo: line.line_no,
      baseMinor: BigInt(line.amount_minor),
      rate: {
        taxRateVersionId: rate.id,
        rateBp: rate.rate_bp,
        roundingScope: rate.rounding_scope,
        roundingMode: rate.rounding_mode,
      },
    });
  }
  const taxes = invoiceTaxes(taxable);
  for (const tax of taxes) {
    await tx.execute(
      sql`INSERT INTO finance.invoice_line_taxes
            (tenant_id, invoice_id, line_no, tax_rate_version_id, rate_bp, rounding_scope,
             rounding_mode, base_minor, tax_minor)
          VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${tax.lineNo},
                  ${tax.taxRateVersionId}::uuid, ${tax.rateBp}, ${tax.roundingScope},
                  ${tax.roundingMode}, ${tax.baseMinor.toString()}::bigint,
                  ${tax.taxMinor.toString()}::bigint)`,
    );
  }
  return taxes;
}

/** The amounts an invoice posts, in minor units. */
export interface IssueAmounts {
  readonly tuition: bigint;
  readonly otherFees: bigint;
  readonly taxTotal: bigint;
  readonly total: bigint;
}

/** Sums tuition, other fees and tax; refuses a total that is not positive. */
export function issueAmounts(lines: readonly LineRow[], taxes: readonly LineTax[]): IssueAmounts {
  let tuition = 0n;
  let otherFees = 0n;
  for (const line of lines) {
    if (line.fee_kind === 'tuition') tuition += BigInt(line.amount_minor);
    else otherFees += BigInt(line.amount_minor);
  }
  const taxTotal = taxes.reduce((sum, tax) => sum + tax.taxMinor, 0n);
  const total = tuition + otherFees + taxTotal;
  if (total <= 0n) throw new BillingError('finance.invoice_zero_total');
  return { tuition, otherFees, taxTotal, total };
}

/**
 * Inserts the installments of the draft's plan, if it has one, and returns
 * the due date: the first installment's, else the draft's own.
 */
export async function insertInstallments(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
  invoice: DraftRow,
  total: bigint,
  issuedOn: string,
): Promise<string | null> {
  if (invoice.installment_plan_id === null) return invoice.due_on;
  const plan = await tx.execute<{
    line_no: number;
    due_offset_days: number | null;
    due_on: string | null;
    share_bp: number;
  }>(
    sql`SELECT l.line_no, l.due_offset_days, l.due_on::text, l.share_bp
          FROM finance.installment_plan_lines l
         WHERE l.tenant_id = ${invoice.fee_tenant_id}::uuid
           AND l.plan_id = ${invoice.installment_plan_id}::uuid
         ORDER BY l.line_no`,
  );
  const installments = splitInstallments(
    total,
    issuedOn,
    plan.rows.map((line) => ({
      lineNo: line.line_no,
      dueOffsetDays: line.due_offset_days,
      dueOn: line.due_on,
      shareBp: line.share_bp,
    })),
  );
  for (const installment of installments) {
    await tx.execute(
      sql`INSERT INTO finance.invoice_installments
            (tenant_id, invoice_id, installment_no, due_on, amount_minor)
          VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid,
                  ${installment.installmentNo}, ${installment.dueOn}::date,
                  ${installment.amountMinor.toString()}::bigint)`,
    );
  }
  return installments.map((item) => item.dueOn).sort()[0]!;
}

/**
 * Posts the invoice: Dr student receivable / Cr deferred tuition revenue,
 * fee revenue and tax payable (D6); a zero side is left out (a line is
 * never zero). Returns the journal entry id.
 */
export async function postInvoiceEntry(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
  invoice: DraftRow,
  amounts: IssueAmounts,
  issuedOn: string,
): Promise<string> {
  const accounts = await billingAccounts(
    tx,
    request.tenantId,
    invoice.bill_to_person_id,
    invoice.currency,
  );
  const credits = [
    { accountId: accounts.deferredTuition, amount: amounts.tuition, memoCode: 'tuition' },
    { accountId: accounts.feeRevenue, amount: amounts.otherFees, memoCode: 'fees' },
    { accountId: accounts.taxPayable, amount: amounts.taxTotal, memoCode: 'tax' },
  ].filter((line) => line.amount > 0n);
  const posted = await postJournalEntry(tx, {
    tenantId: request.tenantId,
    idempotencyKey: `finance.invoice:${invoiceId}`,
    effectiveOn: issuedOn,
    kind: 'invoice',
    description: 'Invoice issued',
    source: { module: 'finance', type: 'finance.invoice', id: invoiceId },
    lines: [
      {
        accountId: accounts.receivable,
        currency: invoice.currency,
        amountMinor: amounts.total,
        memoCode: 'invoice',
      },
      ...credits.map((line) => ({
        accountId: line.accountId,
        currency: invoice.currency,
        amountMinor: -line.amount,
        memoCode: line.memoCode,
      })),
    ],
  });
  return posted.entryId;
}

/** What the issue writes onto the invoice row. */
export interface IssueFinish {
  readonly issuedOn: string;
  readonly dueOn: string | null;
  readonly rounding: LineTax | undefined;
  readonly journalEntryId: string;
  /** The award text recorded at issue (Milestone 2 task 7), or null. */
  readonly award: InvoiceAward | null;
}

/**
 * Allocates the gap-free number last (D13: a rollback gives it back), marks
 * the invoice issued and audits it.
 */
export async function finishIssue(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
  invoice: DraftRow,
  finish: IssueFinish,
): Promise<void> {
  const { issuedOn, dueOn, rounding } = finish;
  const year = Number(issuedOn.slice(0, 4));
  const value = await allocateDocumentNumber(tx, {
    tenantId: request.tenantId,
    seriesCode: 'invoice',
    periodYear: year,
  });
  await tx.execute(
    sql`UPDATE finance.invoices i
           SET status = 'issued', invoice_number = ${invoiceNumber(year, value)},
               issued_on = ${issuedOn}::date, due_on = ${dueOn}::date,
               tax_rounding_scope = ${rounding?.roundingScope ?? null},
               tax_rounding_mode = ${rounding?.roundingMode ?? null},
               journal_entry_id = ${finish.journalEntryId}::uuid,
               program_enrollment_id = ${finish.award?.programEnrollmentId ?? null}::uuid,
               award_disclosure_id = ${finish.award?.disclosureId ?? null}::uuid,
               award_awarding_body = ${finish.award?.awardingBody ?? null}::text,
               award_recognition_notes = ${finish.award?.recognitionNotes ?? null}::text
         WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
  );
  await auditFinanceWrite(tx, request, {
    action: 'finance.invoice.issued',
    targetType: 'finance.invoice',
    targetId: invoiceId,
    subjectPersonId: invoice.bill_to_person_id,
  });
}
