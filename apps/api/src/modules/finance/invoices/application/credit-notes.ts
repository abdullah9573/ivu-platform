import type { CreditNote, RequestCreditNoteRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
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
import {
  finishCreditNote,
  insertCreditTaxes,
  lockNoteForDecision,
  postCreditNoteEntry,
  rejectCreditNote,
} from './credit-note-issue-steps.js';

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
  withdrawn_on: string | null;
  term_starts_on: string | null;
  term_ends_on: string | null;
  entitlement_minor: string | null;
}

/** The withdrawal facts of an unpaid-rest note (task 6 follow-up), or null. */
function withdrawalOf(row: NoteRow): CreditNote['withdrawal'] {
  if (
    row.withdrawn_on === null ||
    row.term_starts_on === null ||
    row.term_ends_on === null ||
    row.entitlement_minor === null
  ) {
    return null;
  }
  return {
    withdrawnOn: row.withdrawn_on,
    termStartsOn: row.term_starts_on,
    termEndsOn: row.term_ends_on,
    entitlementMinor: row.entitlement_minor,
  };
}

async function readCreditNoteIn(
  tx: ContextTransaction,
  tenantId: string,
  creditNoteId: string,
): Promise<CreditNote | undefined> {
  const result = await tx.execute<NoteRow>(
    sql`SELECT n.id::text, n.tenant_id::text, n.invoice_id::text, n.credit_note_number,
               n.reason_code, n.status, i.currency, n.requested_by::text, n.decided_by::text,
               n.issued_on::text, n.journal_entry_id::text, w.withdrawn_on::text,
               w.term_starts_on::text, w.term_ends_on::text, w.entitlement_minor::text
          FROM finance.credit_notes n
          JOIN finance.invoices i ON i.tenant_id = n.tenant_id AND i.id = n.invoice_id
          LEFT JOIN finance.withdrawal_rest_notes w
            ON w.tenant_id = n.tenant_id AND w.credit_note_id = n.id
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
    withdrawal: withdrawalOf(row),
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
      const note = await lockNoteForDecision(tx, request, creditNoteId);
      if (decision.action === 'reject') {
        await rejectCreditNote(tx, request, creditNoteId, note);
        return { id: creditNoteId, value: undefined };
      }
      const issuedOn = decision.issuedOn;
      const amounts = await insertCreditTaxes(tx, request, creditNoteId, note);
      const journalEntryId = await postCreditNoteEntry(
        tx,
        request,
        creditNoteId,
        note,
        amounts,
        issuedOn,
      );
      await finishCreditNote(tx, request, creditNoteId, note, { issuedOn, journalEntryId });
      return { id: creditNoteId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
