import type { Invoice, InvoiceSummary } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import type { RoundingMode, RoundingScope } from '../../billing/domain/billing.js';
import { iso, isoOrNull } from '../../shared/application/finance-access.js';

// Reads of invoices (Milestone 1 task 18; data model 2.11). The total is
// never stored; it is derived from the lines and taxes.

/** One invoice row with its derived subtotal, tax and credited amounts. */
export interface InvoiceRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  invoice_number: string | null;
  status: Invoice['status'];
  bill_to_person_id: string;
  deposit_condition_id: string | null;
  fee_tenant_id: string;
  fee_schedule_version_id: string;
  currency: string;
  installment_plan_id: string | null;
  due_on: string | null;
  issued_on: string | null;
  issued_at_ms: number | null;
  tax_rounding_scope: RoundingScope | null;
  tax_rounding_mode: RoundingMode | null;
  journal_entry_id: string | null;
  program_enrollment_id: string | null;
  award_disclosure_id: string | null;
  award_awarding_body: string | null;
  award_recognition_notes: string | null;
  subtotal_minor: string;
  tax_minor: string;
  credited_minor: string;
  created_at_ms: number;
}

/** The select list of an invoice row (alias `i`), see InvoiceRow. */
export const INVOICE_COLUMNS = sql`i.id::text, i.tenant_id::text, i.invoice_number, i.status,
  i.bill_to_person_id::text, i.deposit_condition_id::text, i.fee_tenant_id::text, i.fee_schedule_version_id::text, i.currency,
  i.installment_plan_id::text, i.due_on::text, i.issued_on::text,
  (extract(epoch FROM i.issued_at) * 1000)::float8 AS issued_at_ms,
  i.tax_rounding_scope, i.tax_rounding_mode, i.journal_entry_id::text,
  i.program_enrollment_id::text, i.award_disclosure_id::text, i.award_awarding_body,
  i.award_recognition_notes,
  (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.invoice_lines l
    WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id)::text AS subtotal_minor,
  (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.invoice_line_taxes t
    WHERE t.tenant_id = i.tenant_id AND t.invoice_id = i.id)::text AS tax_minor,
  ((SELECT coalesce(sum(c.amount_minor), 0) FROM finance.credit_note_lines c
     JOIN finance.credit_notes n ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
    WHERE c.tenant_id = i.tenant_id AND c.invoice_id = i.id AND n.status = 'issued')
   + (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
     JOIN finance.credit_notes n ON n.tenant_id = ct.tenant_id AND n.id = ct.credit_note_id
    WHERE ct.tenant_id = i.tenant_id AND n.invoice_id = i.id AND n.status = 'issued')
  )::text AS credited_minor,
  (extract(epoch FROM i.created_at) * 1000)::float8 AS created_at_ms`;

/** The summary of an invoice row; the total is subtotal plus tax. */
export function toSummary(row: InvoiceRow): InvoiceSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    invoiceNumber: row.invoice_number,
    status: row.status,
    studentPersonId: row.bill_to_person_id,
    depositConditionId: row.deposit_condition_id,
    feeTenantId: row.fee_tenant_id,
    feeScheduleVersionId: row.fee_schedule_version_id,
    currency: row.currency,
    installmentPlanId: row.installment_plan_id,
    dueOn: row.due_on,
    issuedOn: row.issued_on,
    issuedAt: isoOrNull(row.issued_at_ms),
    taxRounding:
      row.tax_rounding_scope === null || row.tax_rounding_mode === null
        ? null
        : { scope: row.tax_rounding_scope, mode: row.tax_rounding_mode },
    journalEntryId: row.journal_entry_id,
    programEnrollmentId: row.program_enrollment_id,
    award:
      // All four or none (invoices_award_text): a partial row reads as none.
      row.award_disclosure_id === null ||
      row.award_awarding_body === null ||
      row.award_recognition_notes === null
        ? null
        : {
            disclosureId: row.award_disclosure_id,
            awardingBody: row.award_awarding_body,
            recognitionNotes: row.award_recognition_notes,
          },
    subtotalMinor: row.subtotal_minor,
    taxMinor: row.tax_minor,
    totalMinor: (BigInt(row.subtotal_minor) + BigInt(row.tax_minor)).toString(),
    creditedMinor: row.credited_minor,
    createdAt: iso(row.created_at_ms),
  };
}

interface LineDetailRow extends Record<string, unknown> {
  line_no: number;
  fee_item_id: string;
  fee_kind: Invoice['lines'][number]['feeKind'];
  description: string;
  quantity: number;
  unit_amount_minor: string;
  discount_minor: string;
  student_award_id: string | null;
  amount_minor: string;
  tax_code_id: string | null;
  intake_id: string | null;
}

interface LineTaxRow extends Record<string, unknown> {
  line_no: number;
  tax_rate_version_id: string;
  rate_bp: number;
  base_minor: string;
  tax_minor: string;
}

interface InstallmentRow extends Record<string, unknown> {
  installment_no: number;
  due_on: string;
  amount_minor: string;
}

/** The invoice's lines, each with its taxes. */
function toLines(lines: readonly LineDetailRow[], taxes: readonly LineTaxRow[]): Invoice['lines'] {
  return lines.map((line) => ({
    lineNo: line.line_no,
    feeItemId: line.fee_item_id,
    feeKind: line.fee_kind,
    description: line.description,
    quantity: line.quantity,
    unitAmountMinor: line.unit_amount_minor,
    discountMinor: line.discount_minor,
    studentAwardId: line.student_award_id,
    amountMinor: line.amount_minor,
    taxCodeId: line.tax_code_id,
    intakeId: line.intake_id,
    taxes: taxes
      .filter((tax) => tax.line_no === line.line_no)
      .map((tax) => ({
        taxRateVersionId: tax.tax_rate_version_id,
        rateBp: tax.rate_bp,
        baseMinor: tax.base_minor,
        taxMinor: tax.tax_minor,
      })),
  }));
}

/** Reads one invoice of the book with its lines, taxes and installments. */
export async function readInvoiceIn(
  tx: ContextTransaction,
  tenantId: string,
  invoiceId: string,
): Promise<Invoice | undefined> {
  const result = await tx.execute<InvoiceRow>(
    sql`SELECT ${INVOICE_COLUMNS} FROM finance.invoices i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  const lines = await tx.execute<LineDetailRow>(
    sql`SELECT l.line_no, l.fee_item_id::text, l.fee_kind, l.description, l.quantity,
               l.unit_amount_minor::text, l.discount_minor::text, l.student_award_id::text,
               l.amount_minor::text, l.tax_code_id::text,
               coalesce(l.intake_id,
                        (SELECT fi.intake_id FROM finance.fee_items fi
                          WHERE fi.tenant_id = l.fee_tenant_id AND fi.id = l.fee_item_id))::text
                 AS intake_id
          FROM finance.invoice_lines l
         WHERE l.tenant_id = ${tenantId}::uuid AND l.invoice_id = ${invoiceId}::uuid
         ORDER BY l.line_no`,
  );
  const taxes = await tx.execute<LineTaxRow>(
    sql`SELECT t.line_no, t.tax_rate_version_id::text, t.rate_bp, t.base_minor::text,
               t.tax_minor::text
          FROM finance.invoice_line_taxes t
         WHERE t.tenant_id = ${tenantId}::uuid AND t.invoice_id = ${invoiceId}::uuid
         ORDER BY t.line_no, t.tax_rate_version_id`,
  );
  const installments = await tx.execute<InstallmentRow>(
    sql`SELECT s.installment_no, s.due_on::text, s.amount_minor::text
          FROM finance.invoice_installments s
         WHERE s.tenant_id = ${tenantId}::uuid AND s.invoice_id = ${invoiceId}::uuid
         ORDER BY s.installment_no`,
  );
  return {
    ...toSummary(row),
    lines: toLines(lines.rows, taxes.rows),
    installments: installments.rows.map((item) => ({
      installmentNo: item.installment_no,
      dueOn: item.due_on,
      amountMinor: item.amount_minor,
    })),
  };
}
