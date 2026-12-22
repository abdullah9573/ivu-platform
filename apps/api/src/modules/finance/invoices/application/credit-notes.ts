import type { CreditNote, RequestCreditNoteRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import { creditNoteTaxes, type RoundingMode } from '../../billing/domain/billing.js';
import {
  allocateDocumentNumber,
  postJournalEntry,
} from '../../ledger/application/ledger-writes.js';
import {
  auditFinanceWrite,
  financeRead,
  financeWrite,
  notFound,
  refusalsMapped,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { requireIssueDate } from '../domain/issue-date.js';
import { billingAccounts } from './billing-accounts.js';

// Credit notes: the only correction of an issued invoice (Milestone 1 task
// 18; database design D6 "Documents"; FINF-05). One person requests a note
// with the net amount per invoice line; a second person approves it after
// a fresh step-up sign-in, which issues it in one transaction: the tax
// given back per line (in proportion, with the invoice's rounding mode, the
// rest of the tax on the last part), the posting (Dr deferred tuition
// revenue, fee revenue and tax payable / Cr student receivable), the
// gap-free CN number, and the status. The database refuses the requester,
// a credit beyond what is left of a line or its tax, and any change after
// issue.

interface NoteRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  invoice_id: string;
  credit_note_number: string | null;
  reason_code: string;
  status: CreditNote['status'];
  currency: string;
  requested_by: string;
  decided_by: string | null;
  issued_on: string | null;
  journal_entry_id: string | null;
}

async function readCreditNoteIn(
  tx: ContextTransaction,
  tenantId: string,
  creditNoteId: string,
): Promise<CreditNote | undefined> {
  const result = await tx.execute<NoteRow>(
    sql`SELECT n.id::text, n.tenant_id::text, n.invoice_id::text, n.credit_note_number,
               n.reason_code, n.status, i.currency, n.requested_by::text, n.decided_by::text,
               n.issued_on::text, n.journal_entry_id::text
          FROM finance.credit_notes n
          JOIN finance.invoices i ON i.tenant_id = n.tenant_id AND i.id = n.invoice_id
         WHERE n.tenant_id = ${tenantId}::uuid AND n.id = ${creditNoteId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  const lines = await tx.execute<{
    line_no: number;
    invoice_line_no: number;
    amount_minor: string;
    tax_minor: string;
  }>(
    sql`SELECT c.line_no, c.invoice_line_no, c.amount_minor::text,
               (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.credit_note_line_taxes t
                 WHERE t.tenant_id = c.tenant_id AND t.credit_note_id = c.credit_note_id
                   AND t.line_no = c.line_no)::text AS tax_minor
          FROM finance.credit_note_lines c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.credit_note_id = ${creditNoteId}::uuid
         ORDER BY c.line_no`,
  );
  const total = lines.rows.reduce(
    (sum, line) => sum + BigInt(line.amount_minor) + BigInt(line.tax_minor),
    0n,
  );
  return {
    id: row.id,
    tenantId: row.tenant_id,
    invoiceId: row.invoice_id,
    creditNoteNumber: row.credit_note_number,
    reasonCode: row.reason_code,
    status: row.status,
    currency: row.currency,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    issuedOn: row.issued_on,
    journalEntryId: row.journal_entry_id,
    lines: lines.rows.map((line) => ({
      lineNo: line.line_no,
      invoiceLineNo: line.invoice_line_no,
      amountMinor: line.amount_minor,
      taxMinor: line.tax_minor,
    })),
    totalMinor: total.toString(),
  };
}

/** Reads one credit note of the book. */
export async function readCreditNote(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  creditNoteId: string,
): Promise<CreditNote> {
  const note = await financeRead(db, caller, (tx) => readCreditNoteIn(tx, tenantId, creditNoteId));
  if (note === undefined) throw notFound();
  return note;
}

/** A requested, decided or replayed credit note. */
export interface CreditNoteOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly creditNote: CreditNote;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<CreditNoteOutcome> {
  return {
    outcome,
    creditNote: await readCreditNote(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** Requests a credit note on an issued invoice of the book. */
export async function requestCreditNote(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
  body: RequestCreditNoteRequest,
): Promise<CreditNoteOutcome> {
  const seen = new Set(body.lines.map((line) => line.invoiceLineNo));
  await refusalsMapped(async () => {
    if (seen.size !== body.lines.length) throw new BillingError('finance.credit_exceeds_invoice');
  });
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.credit_note' },
    async (tx) => {
      const invoice = await tx.execute<{ person: string }>(
        sql`SELECT i.bill_to_person_id::text AS person FROM finance.invoices i
             WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
      );
      const person = invoice.rows[0]?.person;
      if (person === undefined) throw notFound();
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.credit_notes (tenant_id, invoice_id, reason_code)
            VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, ${body.reasonCode})
            RETURNING id::text`,
      );
      const noteId = inserted.rows[0]!.id;
      let lineNo = 0;
      for (const line of body.lines) {
        lineNo += 1;
        await tx.execute(
          sql`INSERT INTO finance.credit_note_lines
                (tenant_id, credit_note_id, invoice_id, line_no, invoice_line_no, amount_minor)
              VALUES (${request.tenantId}::uuid, ${noteId}::uuid, ${invoiceId}::uuid, ${lineNo},
                      ${line.invoiceLineNo}, ${line.amountMinor}::bigint)`,
        );
      }
      await auditFinanceWrite(tx, request, {
        action: 'finance.credit_note.requested',
        targetType: 'finance.credit_note',
        targetId: noteId,
        reasonCode: body.reasonCode,
        subjectPersonId: person,
      });
      return { id: noteId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface CreditLineRow extends Record<string, unknown> {
  line_no: number;
  invoice_line_no: number;
  amount_minor: string;
  fee_kind: string;
  line_amount_minor: string;
  credited_before_minor: string;
}

/**
 * Approves and issues a requested credit note on `issuedOn`, or rejects it.
 * The approver is never the requester (the guard, D16).
 */
export async function decideCreditNote(
  db: Database,
  request: FinanceWriteRequest,
  creditNoteId: string,
  decision:
    { readonly action: 'approve'; readonly issuedOn: string } | { readonly action: 'reject' },
  now: () => Date,
): Promise<CreditNoteOutcome> {
  if (decision.action === 'approve') {
    const issuedOn = decision.issuedOn;
    await refusalsMapped(async () => requireIssueDate(issuedOn, now()));
  }
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.credit_note' },
    async (tx) => {
      const notes = await tx.execute<{
        invoice_id: string;
        status: string;
        person: string;
        currency: string;
        rounding_mode: RoundingMode | null;
      }>(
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
      if (decision.action === 'reject') {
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
        return { id: creditNoteId, value: undefined };
      }
      const issuedOn = decision.issuedOn;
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
        if (line.fee_kind === 'tuition') tuition += BigInt(line.amount_minor);
        else otherFees += BigInt(line.amount_minor);
      }
      const total = tuition + otherFees + taxTotal;
      if (total <= 0n) throw new BillingError('finance.credit_note_empty');

      // Dr deferred tuition revenue, fee revenue and tax payable / Cr student
      // receivable: the invoice's posting in reverse, for the credited part.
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
                   issued_on = ${issuedOn}::date, journal_entry_id = ${posted.entryId}::uuid
             WHERE n.tenant_id = ${request.tenantId}::uuid AND n.id = ${creditNoteId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: 'finance.credit_note.issued',
        targetType: 'finance.credit_note',
        targetId: creditNoteId,
        subjectPersonId: note.person,
      });
      return { id: creditNoteId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
