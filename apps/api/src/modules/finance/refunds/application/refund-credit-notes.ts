import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import {
  auditFinanceWrite,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';

// The credit note of a withdrawal refund's unpaid rest (Milestone 2 task 6;
// CMS-FIN-03, REG-06; decision log 2026-12-24, task 54 open question 1;
// migration 20270101000100). A withdrawal on a partly paid invoice refunds
// cash only; what is still unpaid of the tuition the student no longer owes
// would stay open on the invoice. So the refund request also requests a
// credit note of that rest (finance.withdrawal_credit_lines(), net per
// tuition line), linked to the refund. A second person issues it through
// the usual credit note decision once the refund has succeeded and while it
// is not more than is still open (the database refuses it otherwise); a
// rejected or failed refund rejects its note with it.

/**
 * Requests the credit note of a withdrawal refund's unpaid rest in the
 * refund request's own transaction; nothing when the invoice is fully paid.
 * Returns the credit note id, if one was requested.
 */
export async function requestUnpaidRestCreditNote(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  studentId: string,
): Promise<string | undefined> {
  const lines = await tx.execute<{ invoice_line_no: number; amount_minor: string }>(
    sql`SELECT c.invoice_line_no, c.amount_minor::text
          FROM finance.withdrawal_credit_lines(${request.tenantId}::uuid, ${refundId}::uuid) c`,
  );
  if (lines.rows.length === 0) return undefined;
  const inserted = await tx.execute<{ id: string }>(
    sql`INSERT INTO finance.credit_notes (tenant_id, invoice_id, reason_code, refund_id)
        SELECT r.tenant_id, r.invoice_id, 'withdrawal', r.id FROM finance.refunds r
         WHERE r.tenant_id = ${request.tenantId}::uuid AND r.id = ${refundId}::uuid
        RETURNING id::text`,
  );
  const noteId = inserted.rows[0]!.id;
  let lineNo = 0;
  for (const line of lines.rows) {
    lineNo += 1;
    await tx.execute(
      sql`INSERT INTO finance.credit_note_lines
            (tenant_id, credit_note_id, invoice_id, line_no, invoice_line_no, amount_minor)
          SELECT n.tenant_id, n.id, n.invoice_id, ${lineNo}, ${line.invoice_line_no},
                 ${line.amount_minor}::bigint
            FROM finance.credit_notes n
           WHERE n.tenant_id = ${request.tenantId}::uuid AND n.id = ${noteId}::uuid`,
    );
  }
  await auditFinanceWrite(tx, request, {
    action: 'finance.credit_note.requested',
    targetType: 'finance.credit_note',
    targetId: noteId,
    reasonCode: 'withdrawal',
    subjectPersonId: studentId,
  });
  return noteId;
}

/**
 * Rejects the still requested credit note of a rejected or failed refund,
 * by the second person who decided or sent it, in that step's transaction;
 * the audit reason says which.
 */
export async function rejectRefundCreditNote(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  studentId: string,
  reason: 'refund_rejected' | 'refund_failed',
): Promise<void> {
  const rejected = await tx.execute<{ id: string }>(
    sql`UPDATE finance.credit_notes n SET status = 'rejected'
         WHERE n.tenant_id = ${request.tenantId}::uuid AND n.refund_id = ${refundId}::uuid
           AND n.status = 'requested'
     RETURNING n.id::text`,
  );
  const noteId = rejected.rows[0]?.id;
  if (noteId === undefined) return;
  await auditFinanceWrite(tx, request, {
    action: 'finance.credit_note.rejected',
    targetType: 'finance.credit_note',
    targetId: noteId,
    reasonCode: reason,
    subjectPersonId: studentId,
  });
}
