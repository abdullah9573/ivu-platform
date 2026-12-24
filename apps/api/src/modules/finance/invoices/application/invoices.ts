import type {
  DraftInvoiceRequest,
  Invoice,
  InvoiceSummary,
  ListInvoicesQuery,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  personKeyId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import {
  awardDiscount,
  invoiceTaxes,
  lineNet,
  splitInstallments,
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
  financeContext,
  financeRead,
  financeWrite,
  iso,
  isoOrNull,
  notFound,
  refusalsMapped,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { requireIssueDate } from '../domain/issue-date.js';
import { requireBillableStudent } from '../../shared/application/billed-student.js';
import { billingAccounts, ensureBillingAccounts } from './billing-accounts.js';

// Invoices (Milestone 1 task 18; database design D5, D6, D13; data model
// 2.11; CMS-FIN-01, FINF-01, FINF-03). A draft is priced from an approved
// fee version: each line copies its fee item (the price snapshot) and
// takes off an approved award; the bill-to details are encrypted under the
// book's finance key. Issuing it, in one transaction: the tax rows from the
// rate versions in force on the issue date with their rounding rule, the
// installments of its plan, the posting (Dr student receivable / Cr
// deferred tuition revenue, fee revenue and tax payable), the gap-free
// number, and the status. After that nothing changes: the guard refuses
// every edit, and corrections are credit notes. The total is never stored;
// it is derived from the lines and taxes.

/** Bytes of a text value to encrypt. */
function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/**
 * The book's finance data key, created on first use in a transaction of its
 * own (the key store call is not part of a business transaction). A second
 * first use racing this one keeps the winner's key.
 */
export async function ensureBookKey(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: FinanceCaller,
  tenantId: string,
): Promise<string> {
  const read = () =>
    withTransactionContext(db, financeContext(caller), async (tx) => {
      const result = await tx.execute<{ dek_id: string }>(
        sql`SELECT k.dek_id::text FROM finance.book_keys k WHERE k.tenant_id = ${tenantId}::uuid`,
      );
      return result.rows[0]?.dek_id;
    });
  const existing = await read();
  if (existing !== undefined) return existing;
  const dekId = await keyStore.createDataKey();
  await withTransactionContext(db, financeContext(caller), (tx) =>
    tx.execute(
      sql`INSERT INTO finance.book_keys (tenant_id, dek_id)
          VALUES (${tenantId}::uuid, ${dekId}::uuid)
          ON CONFLICT (tenant_id) DO NOTHING`,
    ),
  );
  const chosen = await read();
  if (chosen === undefined) throw notFound();
  return chosen;
}

interface InvoiceRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  invoice_number: string | null;
  status: Invoice['status'];
  bill_to_person_id: string;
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
  subtotal_minor: string;
  tax_minor: string;
  credited_minor: string;
  created_at_ms: number;
}

const INVOICE_COLUMNS = sql`i.id::text, i.tenant_id::text, i.invoice_number, i.status,
  i.bill_to_person_id::text, i.fee_tenant_id::text, i.fee_schedule_version_id::text, i.currency,
  i.installment_plan_id::text, i.due_on::text, i.issued_on::text,
  (extract(epoch FROM i.issued_at) * 1000)::float8 AS issued_at_ms,
  i.tax_rounding_scope, i.tax_rounding_mode, i.journal_entry_id::text,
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

function toSummary(row: InvoiceRow): InvoiceSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    invoiceNumber: row.invoice_number,
    status: row.status,
    studentPersonId: row.bill_to_person_id,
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
    subtotalMinor: row.subtotal_minor,
    taxMinor: row.tax_minor,
    totalMinor: (BigInt(row.subtotal_minor) + BigInt(row.tax_minor)).toString(),
    creditedMinor: row.credited_minor,
    createdAt: iso(row.created_at_ms),
  };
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
  const lines = await tx.execute<{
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
  }>(
    sql`SELECT l.line_no, l.fee_item_id::text, l.fee_kind, l.description, l.quantity,
               l.unit_amount_minor::text, l.discount_minor::text, l.student_award_id::text,
               l.amount_minor::text, l.tax_code_id::text
          FROM finance.invoice_lines l
         WHERE l.tenant_id = ${tenantId}::uuid AND l.invoice_id = ${invoiceId}::uuid
         ORDER BY l.line_no`,
  );
  const taxes = await tx.execute<{
    line_no: number;
    tax_rate_version_id: string;
    rate_bp: number;
    base_minor: string;
    tax_minor: string;
  }>(
    sql`SELECT t.line_no, t.tax_rate_version_id::text, t.rate_bp, t.base_minor::text,
               t.tax_minor::text
          FROM finance.invoice_line_taxes t
         WHERE t.tenant_id = ${tenantId}::uuid AND t.invoice_id = ${invoiceId}::uuid
         ORDER BY t.line_no, t.tax_rate_version_id`,
  );
  const installments = await tx.execute<{
    installment_no: number;
    due_on: string;
    amount_minor: string;
  }>(
    sql`SELECT s.installment_no, s.due_on::text, s.amount_minor::text
          FROM finance.invoice_installments s
         WHERE s.tenant_id = ${tenantId}::uuid AND s.invoice_id = ${invoiceId}::uuid
         ORDER BY s.installment_no`,
  );
  return {
    ...toSummary(row),
    lines: lines.rows.map((line) => ({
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
      taxes: taxes.rows
        .filter((tax) => tax.line_no === line.line_no)
        .map((tax) => ({
          taxRateVersionId: tax.tax_rate_version_id,
          rateBp: tax.rate_bp,
          baseMinor: tax.base_minor,
          taxMinor: tax.tax_minor,
        })),
    })),
    installments: installments.rows.map((item) => ({
      installmentNo: item.installment_no,
      dueOn: item.due_on,
      amountMinor: item.amount_minor,
    })),
  };
}

/** Reads one invoice of the book. */
export async function readInvoice(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  invoiceId: string,
): Promise<Invoice> {
  const invoice = await financeRead(db, caller, (tx) => readInvoiceIn(tx, tenantId, invoiceId));
  if (invoice === undefined) throw notFound();
  return invoice;
}

/** One page of the book's invoices, in id order. */
export function listInvoices(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListInvoicesQuery & { readonly afterId?: string },
): Promise<InvoiceSummary[]> {
  return financeRead(db, caller, async (tx) => {
    const result = await tx.execute<InvoiceRow>(
      sql`SELECT ${INVOICE_COLUMNS} FROM finance.invoices i
           WHERE i.tenant_id = ${tenantId}::uuid
             AND (${query.studentPersonId ?? null}::uuid IS NULL
                  OR i.bill_to_person_id = ${query.studentPersonId ?? null}::uuid)
             AND (${query.status ?? null}::text IS NULL OR i.status = ${query.status ?? null})
             AND (${query.afterId ?? null}::uuid IS NULL OR i.id > ${query.afterId ?? null}::uuid)
           ORDER BY i.id LIMIT ${query.limit + 1}`,
    );
    return result.rows.map(toSummary);
  });
}

/** A drafted, issued, cancelled or replayed invoice. */
export interface InvoiceOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly invoice: Invoice;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<InvoiceOutcome> {
  return {
    outcome,
    invoice: await readInvoice(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

interface FeeItemRow extends Record<string, unknown> {
  kind: string;
  description: string;
  amount_minor: string;
  tax_code_id: string | null;
}

interface AwardRow extends Record<string, unknown> {
  amount_minor: string | null;
  percent_bp: number | null;
}

/**
 * Drafts an invoice from an approved fee version (CMS-FIN-01). The bill-to
 * details are encrypted before the transaction under the book's finance
 * key; the lines copy their fee items and take off their awards (the
 * database checks both again).
 */
export async function draftInvoice(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: FinanceWriteRequest,
  body: DraftInvoiceRequest,
): Promise<InvoiceOutcome> {
  // The book bills only its own students (task 28b), asked of sis before
  // anything is written.
  await refusalsMapped(() =>
    requireBillableStudent(db, request, body.studentPersonId, 'finance.invoice.draft'),
  );
  // The book key and the ciphertext come before the business transaction:
  // the key store is not part of it.
  const { dekId, legalName, address, taxId } = await refusalsMapped(async () => {
    const dek = await ensureBookKey(db, keyStore, request.caller, request.tenantId);
    const keyId = personKeyId(dek);
    const encrypt = (value: string | undefined) =>
      value === undefined ? Promise.resolve(null) : keyStore.encrypt(keyId, utf8(value));
    return {
      dekId: dek,
      legalName: await keyStore.encrypt(keyId, utf8(body.billTo.legalName)),
      address: await encrypt(body.billTo.address),
      taxId: await encrypt(body.billTo.taxId),
    };
  });
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.invoice' },
    async (tx) => {
      const version = await tx.execute<{ currency: string }>(
        sql`SELECT v.currency FROM finance.fee_schedule_versions v
             WHERE v.tenant_id = ${body.feeTenantId}::uuid
               AND v.id = ${body.feeScheduleVersionId}::uuid`,
      );
      const currency = version.rows[0]?.currency;
      if (currency === undefined) throw notFound();
      // The student stays a loose person reference (D9); sis answered above
      // that the book may bill them (task 28b).
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.invoices (tenant_id, bill_to_person_id, fee_tenant_id,
                                          fee_schedule_version_id, currency,
                                          installment_plan_id, due_on)
            VALUES (${request.tenantId}::uuid, ${body.studentPersonId}::uuid,
                    ${body.feeTenantId}::uuid, ${body.feeScheduleVersionId}::uuid, ${currency},
                    ${body.installmentPlanId ?? null}::uuid, ${body.dueOn ?? null}::date)
            RETURNING id::text`,
      );
      const invoiceId = inserted.rows[0]!.id;
      await tx.execute(
        sql`INSERT INTO finance.invoice_bill_to (tenant_id, invoice_id, dek_id, legal_name_enc,
                                                 address_enc, tax_id_enc)
            VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${dekId}::uuid,
                    ${Buffer.from(legalName.bytes)},
                    ${address === null ? null : Buffer.from(address.bytes)},
                    ${taxId === null ? null : Buffer.from(taxId.bytes)})`,
      );
      let lineNo = 0;
      for (const line of body.lines) {
        lineNo += 1;
        const items = await tx.execute<FeeItemRow>(
          sql`SELECT f.kind, f.description, f.amount_minor::text, f.tax_code_id::text
                FROM finance.fee_items f
               WHERE f.tenant_id = ${body.feeTenantId}::uuid AND f.id = ${line.feeItemId}::uuid
                 AND f.fee_schedule_version_id = ${body.feeScheduleVersionId}::uuid`,
        );
        const item = items.rows[0];
        if (item === undefined) throw new BillingError('finance.fee_item_unknown');
        const unit = BigInt(item.amount_minor);
        const gross = BigInt(line.quantity) * unit;
        let discount = 0n;
        if (line.studentAwardId !== undefined) {
          const awards = await tx.execute<AwardRow>(
            sql`SELECT a.amount_minor::text, a.percent_bp FROM finance.student_awards a
                 WHERE a.tenant_id = ${request.tenantId}::uuid
                   AND a.id = ${line.studentAwardId}::uuid AND a.status = 'approved'
                   AND a.student_person_id = ${body.studentPersonId}::uuid`,
          );
          const award = awards.rows[0];
          if (award === undefined) throw new BillingError('finance.award_not_applicable');
          discount = awardDiscount(gross, {
            amountMinor: award.amount_minor === null ? null : BigInt(award.amount_minor),
            percentBp: award.percent_bp,
          });
        }
        const net = lineNet(line.quantity, unit, discount);
        await tx.execute(
          sql`INSERT INTO finance.invoice_lines
                (tenant_id, invoice_id, line_no, fee_tenant_id, fee_schedule_version_id,
                 fee_item_id, fee_kind, description, quantity, unit_amount_minor,
                 discount_minor, student_award_id, amount_minor, tax_code_id)
              VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${lineNo},
                      ${body.feeTenantId}::uuid, ${body.feeScheduleVersionId}::uuid,
                      ${line.feeItemId}::uuid, ${item.kind}, ${item.description},
                      ${line.quantity}, ${unit.toString()}::bigint, ${discount.toString()}::bigint,
                      ${line.studentAwardId ?? null}::uuid, ${net.toString()}::bigint,
                      ${item.tax_code_id}::uuid)`,
        );
      }
      await auditFinanceWrite(tx, request, {
        action: 'finance.invoice.drafted',
        targetType: 'finance.invoice',
        targetId: invoiceId,
        subjectPersonId: body.studentPersonId,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface DraftRow extends Record<string, unknown> {
  status: string;
  bill_to_person_id: string;
  currency: string;
  fee_tenant_id: string;
  installment_plan_id: string | null;
  due_on: string | null;
}

interface LineRow extends Record<string, unknown> {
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
 * Issues a draft on `issuedOn` (the book's date: the server's UTC date,
 * give or take one day for the book's time zone). Everything happens in one
 * transaction; the database checks the result before it commits.
 */
export async function issueInvoice(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
  issuedOn: string,
  now: () => Date,
): Promise<InvoiceOutcome> {
  await refusalsMapped(async () => requireIssueDate(issuedOn, now()));
  // The accounts exist before the posting transaction (billing-accounts.ts).
  const draft = await financeRead(db, request.caller, async (tx) => {
    const result = await tx.execute<DraftRow>(
      sql`SELECT i.status, i.bill_to_person_id::text, i.currency FROM finance.invoices i
           WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
    );
    return result.rows[0];
  });
  if (draft === undefined) throw notFound();
  if (draft.status === 'draft') {
    // Still the book's student at issue (a link may have closed since the
    // draft, task 28b).
    await refusalsMapped(() =>
      requireBillableStudent(db, request, draft.bill_to_person_id, 'finance.invoice.issue'),
    );
    await refusalsMapped(() =>
      ensureBillingAccounts(
        db,
        request.caller,
        request.tenantId,
        draft.bill_to_person_id,
        draft.currency,
      ),
    );
  }
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.invoice' },
    async (tx) => {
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
      // The tax rate in force on the issue date, per tax code (FINF-03).
      const taxable: TaxableLine[] = [];
      for (const line of lines.rows) {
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
      let tuition = 0n;
      let otherFees = 0n;
      for (const line of lines.rows) {
        if (line.fee_kind === 'tuition') tuition += BigInt(line.amount_minor);
        else otherFees += BigInt(line.amount_minor);
      }
      const taxTotal = taxes.reduce((sum, tax) => sum + tax.taxMinor, 0n);
      const total = tuition + otherFees + taxTotal;
      if (total <= 0n) throw new BillingError('finance.invoice_zero_total');

      let dueOn = invoice.due_on;
      if (invoice.installment_plan_id !== null) {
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
        dueOn = installments.map((item) => item.dueOn).sort()[0]!;
      }

      // Dr student receivable / Cr deferred tuition revenue, fee revenue and
      // tax payable (D6); a zero side is left out (a line is never zero).
      const accounts = await billingAccounts(
        tx,
        request.tenantId,
        invoice.bill_to_person_id,
        invoice.currency,
      );
      const credits = [
        { accountId: accounts.deferredTuition, amount: tuition, memoCode: 'tuition' },
        { accountId: accounts.feeRevenue, amount: otherFees, memoCode: 'fees' },
        { accountId: accounts.taxPayable, amount: taxTotal, memoCode: 'tax' },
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
            amountMinor: total,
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

      // The gap-free number last (D13): a rollback gives it back.
      const year = Number(issuedOn.slice(0, 4));
      const value = await allocateDocumentNumber(tx, {
        tenantId: request.tenantId,
        seriesCode: 'invoice',
        periodYear: year,
      });
      const rounding = taxes[0];
      await tx.execute(
        sql`UPDATE finance.invoices i
               SET status = 'issued', invoice_number = ${invoiceNumber(year, value)},
                   issued_on = ${issuedOn}::date, due_on = ${dueOn}::date,
                   tax_rounding_scope = ${rounding?.roundingScope ?? null},
                   tax_rounding_mode = ${rounding?.roundingMode ?? null},
                   journal_entry_id = ${posted.entryId}::uuid
             WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: 'finance.invoice.issued',
        targetType: 'finance.invoice',
        targetId: invoiceId,
        subjectPersonId: invoice.bill_to_person_id,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

/** Cancels a draft (never an issued invoice: that takes a credit note). */
export async function cancelInvoice(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
): Promise<InvoiceOutcome> {
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.invoice' },
    async (tx) => {
      const updated = await tx.execute<{ person: string }>(
        sql`UPDATE finance.invoices i SET status = 'cancelled'
             WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid
            RETURNING i.bill_to_person_id::text AS person`,
      );
      const person = updated.rows[0]?.person;
      if (person === undefined) throw notFound();
      await auditFinanceWrite(tx, request, {
        action: 'finance.invoice.cancelled',
        targetType: 'finance.invoice',
        targetId: invoiceId,
        subjectPersonId: person,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
