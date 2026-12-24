import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import { creditNoteTaxes, type RoundingMode } from '../../billing/domain/billing.js';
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

// Steps of deciding a credit note (Milestone 1 task 18; database design D6
// "Documents"; FINF-05). Each step takes the decision transaction: the tax
// given back per line, the posting, the gap-free CN number and the status
// commit or roll back together.

/** The requested note and its invoice's facts, locked for the decision. */
export interface DecidedNote extends Record<string, unknown> {
  invoice_id: string;
  status: string;
  person: string;
  currency: string;
  rounding_mode: RoundingMode | null;
}

/** Locks the note's invoice; refuses an unknown or already decided note. */
export async function lockNoteForDecision(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
): Promise<DecidedNote> {
  const notes = await tx.execute<DecidedNote>(
    sql`SELECT n.invoice_id::text, n.status, i.bill_to_person_id::text AS person, i.currency,
               i.tax_rounding_mode AS rounding_mode
          FROM finance.credit_notes n
          JOIN finance.invoices i ON i.tenant_id = n.tenant_id AND i.id = n.invoice_id
         WHERE n.tenant_id = ${request.tenantId}::uuid AND n.id = ${creditNoteId}::uuid
           FOR UPDATE OF i`,
  );
  const note = notes.rows[0];
  if (note === undefined) throw notFound();
  if (note.status !== 'requested') throw new BillingError('finance.credit_note_issued');
  return note;
}

/** Rejects the note and audits it. */
export async function rejectCreditNote(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
  note: DecidedNote,
): Promise<void> {
  await tx.execute(
    sql`UPDATE finance.credit_notes n SET status = 'rejected'
         WHERE n.tenant_id = ${request.tenantId}::uuid AND n.id = ${creditNoteId}::uuid`,
  );
  await auditFinanceWrite(tx, request, {
    action: 'finance.credit_note.rejected',
    targetType: 'finance.credit_note',
    targetId: creditNoteId,
    subjectPersonId: note.person,
  });
}

interface CreditLineRow extends Record<string, unknown> {
  line_no: number;
  invoice_line_no: number;
  amount_minor: string;
  fee_kind: string;
  line_amount_minor: string;
  credited_before_minor: string;
}

/** The amounts a credit note posts, in minor units. */
export interface CreditAmounts {
  readonly tuition: bigint;
  readonly otherFees: bigint;
  readonly taxTotal: bigint;
}

/**
 * Inserts the tax given back on one note line (in proportion, with the
 * invoice's rounding mode, the rest of the tax on the last part); returns
 * its sum.
 */
async function insertLineCreditTaxes(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
  note: DecidedNote,
  line: CreditLineRow,
): Promise<bigint> {
  const taxes = await tx.execute<{
    tax_rate_version_id: string;
    tax_minor: string;
    credited_before_minor: string;
  }>(
    sql`SELECT t.tax_rate_version_id::text, t.tax_minor::text,
               (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
                  JOIN finance.credit_note_lines c
                    ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
                   AND c.line_no = ct.line_no
                  JOIN finance.credit_notes n
                    ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                 WHERE c.tenant_id = t.tenant_id AND c.invoice_id = t.invoice_id
                   AND c.invoice_line_no = t.line_no
                   AND ct.tax_rate_version_id = t.tax_rate_version_id
                   AND n.status = 'issued')::text AS credited_before_minor
          FROM finance.invoice_line_taxes t
         WHERE t.tenant_id = ${request.tenantId}::uuid AND t.invoice_id = ${note.invoice_id}::uuid
           AND t.line_no = ${line.invoice_line_no}`,
  );
  const credited = creditNoteTaxes({
    creditMinor: BigInt(line.amount_minor),
    lineAmountMinor: BigInt(line.line_amount_minor),
    creditedBeforeMinor: BigInt(line.credited_before_minor),
    taxes: taxes.rows.map((tax) => ({
      taxRateVersionId: tax.tax_rate_version_id,
      taxMinor: BigInt(tax.tax_minor),
      creditedBeforeMinor: BigInt(tax.credited_before_minor),
    })),
    roundingMode: note.rounding_mode ?? 'half_up',
  });
  let taxTotal = 0n;
  for (const tax of credited) {
    await tx.execute(
      sql`INSERT INTO finance.credit_note_line_taxes
            (tenant_id, credit_note_id, line_no, tax_rate_version_id, base_minor, tax_minor)
          VALUES (${request.tenantId}::uuid, ${creditNoteId}::uuid, ${line.line_no},
                  ${tax.taxRateVersionId}::uuid, ${tax.baseMinor.toString()}::bigint,
                  ${tax.taxMinor.toString()}::bigint)`,
    );
    taxTotal += tax.taxMinor;
  }
  return taxTotal;
}

/**
 * Inserts the tax given back on every line of the note and sums what it
 * credits; refuses a note that credits nothing.
 */
export async function insertCreditTaxes(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
  note: DecidedNote,
): Promise<CreditAmounts> {
  const lines = await tx.execute<CreditLineRow>(
    sql`SELECT c.line_no, c.invoice_line_no, c.amount_minor::text, l.fee_kind,
               l.amount_minor::text AS line_amount_minor,
               (SELECT coalesce(sum(o.amount_minor), 0) FROM finance.credit_note_lines o
                  JOIN finance.credit_notes n
                    ON n.tenant_id = o.tenant_id AND n.id = o.credit_note_id
                 WHERE o.tenant_id = c.tenant_id AND o.invoice_id = c.invoice_id
                   AND o.invoice_line_no = c.invoice_line_no
                   AND n.status = 'issued')::text AS credited_before_minor
          FROM finance.credit_note_lines c
          JOIN finance.invoice_lines l
            ON l.tenant_id = c.tenant_id AND l.invoice_id = c.invoice_id
           AND l.line_no = c.invoice_line_no
         WHERE c.tenant_id = ${request.tenantId}::uuid
           AND c.credit_note_id = ${creditNoteId}::uuid
         ORDER BY c.line_no`,
  );
  let tuition = 0n;
  let otherFees = 0n;
  let taxTotal = 0n;
  for (const line of lines.rows) {
    taxTotal += await insertLineCreditTaxes(tx, request, creditNoteId, note, line);
    if (line.fee_kind === 'tuition') tuition += BigInt(line.amount_minor);
    else otherFees += BigInt(line.amount_minor);
  }
  const total = tuition + otherFees + taxTotal;
  if (total <= 0n) throw new BillingError('finance.credit_note_empty');
  return { tuition, otherFees, taxTotal };
}

/**
 * Posts the note: Dr deferred tuition revenue, fee revenue and tax payable
 * / Cr student receivable, the invoice's posting in reverse for the
 * credited part. Returns the journal entry id.
 */
export async function postCreditNoteEntry(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
  note: DecidedNote,
  amounts: CreditAmounts,
  issuedOn: string,
): Promise<string> {
  const { tuition, otherFees, taxTotal } = amounts;
  const total = tuition + otherFees + taxTotal;
  const accounts = await billingAccounts(tx, request.tenantId, note.person, note.currency);
  const debits = [
    { accountId: accounts.deferredTuition, amount: tuition, memoCode: 'tuition' },
    { accountId: accounts.feeRevenue, amount: otherFees, memoCode: 'fees' },
    { accountId: accounts.taxPayable, amount: taxTotal, memoCode: 'tax' },
  ].filter((line) => line.amount > 0n);
  const posted = await postJournalEntry(tx, {
    tenantId: request.tenantId,
    idempotencyKey: `finance.credit_note:${creditNoteId}`,
    effectiveOn: issuedOn,
    kind: 'credit_note',
    description: 'Credit note issued',
    source: { module: 'finance', type: 'finance.credit_note', id: creditNoteId },
    lines: [
      ...debits.map((line) => ({
        accountId: line.accountId,
        currency: note.currency,
        amountMinor: line.amount,
        memoCode: line.memoCode,
      })),
      {
        accountId: accounts.receivable,
        currency: note.currency,
        amountMinor: -total,
        memoCode: 'credit_note',
      },
    ],
  });
  return posted.entryId;
}

/** Allocates the gap-free CN number, marks the note issued and audits it. */
export async function finishCreditNote(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  creditNoteId: string,
  note: DecidedNote,
  issue: { readonly issuedOn: string; readonly journalEntryId: string },
): Promise<void> {
  const { issuedOn } = issue;
  const year = Number(issuedOn.slice(0, 4));
  const value = await allocateDocumentNumber(tx, {
    tenantId: request.tenantId,
    seriesCode: 'credit_note',
    periodYear: year,
  });
  await tx.execute(
    sql`UPDATE finance.credit_notes n
           SET status = 'issued',
               credit_note_number = ${`CN-${year}-${value.toString().padStart(6, '0')}`},
               issued_on = ${issuedOn}::date, journal_entry_id = ${issue.journalEntryId}::uuid
         WHERE n.tenant_id = ${request.tenantId}::uuid AND n.id = ${creditNoteId}::uuid`,
  );
  await auditFinanceWrite(tx, request, {
    action: 'finance.credit_note.issued',
    targetType: 'finance.credit_note',
    targetId: creditNoteId,
    subjectPersonId: note.person,
  });
}
