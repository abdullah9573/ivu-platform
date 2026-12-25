import type { CreditNote, RequestWithdrawalCreditNoteRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { readIntakeFacts } from '../../../sis/index.js';
import { readCreditNote } from '../../invoices/application/credit-notes.js';
import {
  auditFinanceWrite,
  financeContext,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { RefundError } from '../domain/refund-error.js';
import { refundRead, refundRefusalsMapped, refundWrite } from './refund-access.js';

// The credit note of a withdrawal's unpaid rest when nothing is refundable
// (Milestone 2 task 6 follow-up; CMS-FIN-03, REG-06; Decisions 36;
// migration 20270132000000). Task 6 requests that note with the
// withdrawal's refund; a student who paid no more than the earned part of
// the term has no refund, so a finance officer (`finance.refund.request`)
// requests the note on its own with the withdrawal day. The server reads
// the term from the invoice's tuition intake (in sis, its own transaction,
// D9); the database computes the rest (finance.withdrawal_rest_lines()) and
// refuses it while a refund is due or in flight. A second person issues it
// through the usual credit note decision. The note is marked in
// finance.withdrawal_rest_notes with the facts it was computed from (the
// database sets the entitlement), which the approver reads on the note and
// the database checks again when it is issued.
// TODO(M1-29): take the withdrawal day from the student's withdrawal record
// once one exists, as the withdrawal refund's (refunds.ts).

/** The term of the invoice's tuition: its intake's session. */
interface Term {
  readonly startsOn: string;
  readonly endsOn: string;
}

/**
 * The term of an issued invoice's tuition: every tuition line must name one
 * and the same intake (fee items by cohort, CMS-FIN-01), as a withdrawal
 * refund's term (Decisions 36); any other shape is refused.
 */
async function invoiceTuitionTerm(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  invoiceId: string,
): Promise<Term> {
  const intakes = await refundRead(db, caller, async (tx) => {
    const invoice = await tx.execute<{ one: number }>(
      sql`SELECT 1 AS one FROM finance.invoices i
           WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${invoiceId}::uuid
             AND i.status = 'issued'`,
    );
    if (invoice.rows.length === 0) throw new RefundError('finance.invoice_not_found');
    const result = await tx.execute<{ intake_id: string | null }>(
      sql`SELECT DISTINCT fi.intake_id::text AS intake_id
            FROM finance.invoice_lines l
            LEFT JOIN finance.fee_items fi
              ON fi.tenant_id = l.fee_tenant_id AND fi.id = l.fee_item_id
           WHERE l.tenant_id = ${tenantId}::uuid AND l.invoice_id = ${invoiceId}::uuid
             AND l.fee_kind = 'tuition'`,
    );
    return result.rows.map((row) => row.intake_id);
  });
  const intakeId = intakes[0];
  if (intakes.length !== 1 || intakeId === null || intakeId === undefined) {
    throw new RefundError('finance.refund_term_unknown');
  }
  const facts = await readIntakeFacts(db, financeContext(caller), [intakeId]);
  const intake = facts.get(intakeId);
  if (intake === undefined) throw new RefundError('finance.refund_term_unknown');
  return { startsOn: intake.startsOn, endsOn: intake.endsOn };
}

async function insertRestNote(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  invoiceId: string,
  lines: readonly { readonly invoice_line_no: number; readonly amount_minor: string }[],
): Promise<string> {
  const inserted = await tx.execute<{ id: string }>(
    sql`INSERT INTO finance.credit_notes (tenant_id, invoice_id, reason_code)
        VALUES (${request.tenantId}::uuid, ${invoiceId}::uuid, 'withdrawal')
        RETURNING id::text`,
  );
  const noteId = inserted.rows[0]!.id;
  let lineNo = 0;
  for (const line of lines) {
    lineNo += 1;
    await tx.execute(
      sql`INSERT INTO finance.credit_note_lines
            (tenant_id, credit_note_id, invoice_id, line_no, invoice_line_no, amount_minor)
          VALUES (${request.tenantId}::uuid, ${noteId}::uuid, ${invoiceId}::uuid, ${lineNo},
                  ${line.invoice_line_no}, ${line.amount_minor}::bigint)`,
    );
  }
  return noteId;
}

/** A requested or replayed credit note of a withdrawal's unpaid rest. */
export interface WithdrawalRestOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly creditNote: CreditNote;
}

/**
 * Requests the credit note of a withdrawal's unpaid rest on an issued
 * invoice when nothing paid is refundable. Refused while a refund is due
 * (409 `finance.withdrawal_refund_due`: the refund requests it) or in
 * flight, for a future withdrawal day, and when nothing is left to credit
 * (409 `finance.withdrawal_nothing_unpaid`).
 */
export async function requestWithdrawalRestCreditNote(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
  body: RequestWithdrawalCreditNoteRequest,
): Promise<WithdrawalRestOutcome> {
  const term = await invoiceTuitionTerm(db, request.caller, request.tenantId, invoiceId);
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.credit_note' },
    async (tx) => {
      const invoice = await tx.execute<{ person: string }>(
        sql`SELECT i.bill_to_person_id::text AS person FROM finance.invoices i
             WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid
             FOR UPDATE`,
      );
      const person = invoice.rows[0]?.person;
      if (person === undefined) throw new RefundError('finance.invoice_not_found');
      const lines = await tx.execute<{ invoice_line_no: number; amount_minor: string }>(
        sql`SELECT c.invoice_line_no, c.amount_minor::text
              FROM finance.withdrawal_rest_lines(${request.tenantId}::uuid, ${invoiceId}::uuid,
                     ${body.withdrawnOn}::date, ${term.startsOn}::date, ${term.endsOn}::date) c`,
      );
      if (lines.rows.length === 0) throw new RefundError('finance.withdrawal_nothing_unpaid');
      const noteId = await insertRestNote(tx, request, invoiceId, lines.rows);
      await tx.execute(
        sql`INSERT INTO finance.withdrawal_rest_notes (tenant_id, credit_note_id, invoice_id,
                                                       withdrawn_on, term_starts_on, term_ends_on)
            VALUES (${request.tenantId}::uuid, ${noteId}::uuid, ${invoiceId}::uuid,
                    ${body.withdrawnOn}::date, ${term.startsOn}::date, ${term.endsOn}::date)`,
      );
      await auditFinanceWrite(tx, request, {
        action: 'finance.credit_note.requested',
        targetType: 'finance.credit_note',
        targetId: noteId,
        reasonCode: 'withdrawal',
        subjectPersonId: person,
      });
      return { id: noteId, value: undefined };
    },
  );
  const creditNote = await refundRefusalsMapped(() =>
    readCreditNote(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  );
  return { outcome, creditNote };
}
