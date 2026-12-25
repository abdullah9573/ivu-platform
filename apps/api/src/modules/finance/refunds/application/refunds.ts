import type { ListRefundsQuery, Refund, RefundPage, RequestRefundRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  decodeIdCursor,
  pageOf,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { readIntakeFacts } from '../../../sis/index.js';
import { parseMinorUnits } from '../../ledger/domain/money.js';
import type { PaymentProvider } from '../../payments/domain/payment-provider.js';
import {
  auditFinanceWrite,
  financeContext,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { RefundError } from '../domain/refund-error.js';
import { refundProblem, refundRead, refundRefusalsMapped, refundWrite } from './refund-access.js';
import { rejectRefundCreditNote, requestUnpaidRestCreditNote } from './refund-credit-notes.js';
import { settleWithProvider } from './refund-provider.js';

// Refunds with dual approval (Milestone 1 task 54; CMS-FIN-03, FINF-04,
// REG-06; milestone Decisions 36, 43; database design D6, D16; threat model
// API-2, API-5, INT-1).
//
// 1. A finance officer of the book (`finance.refund.request`) requests a
//    refund of one succeeded payment with an amount and a reason code; for
//    a withdrawal also its day, and the server reads the term from the
//    invoice's tuition intake (sis, its own transaction, D9). The guard
//    sets the invoice, the payer, the original payment method, the rules
//    in force and the amounts, and refuses a refund above the rules or
//    above what is left of the captured amount.
// 2. A second person (`finance.refund.approve`, after a fresh step-up),
//    never the requester or the payer, approves or rejects it; the guard
//    checks the limits again under the invoice's lock.
// 3. After that commit, outside any transaction, the provider of the
//    original payment receives the refund keyed by our refund id (a retry
//    never refunds twice); a short transaction records its answer: `sent`
//    while pending, `failed`, or `succeeded` with the one balanced posting
//    (Cr provider clearing / Dr deferred tuition revenue, fee revenue and
//    tax payable, ledger key `finance.refund:<id>`) and the refund date the
//    provider's statement shows. POST .../send asks again for a refund
//    that is still approved or sent.
//
// Every request, decision and outcome writes an audit event (codes and ids
// only); refusals are fixed codes, never the database message.
//
// TODO(M1-29): take the withdrawal day from the student's withdrawal record
// once course and program withdrawals exist; until then the finance officer
// states it and the approver checks it.
// Whose rules (Milestone 2 task 6, settling task 54's follow-up on HQ rules): a
// franchise book its own; on the HQ book, the franchise whose local tuition
// was billed, and HQ's own rules for HQ default tuition (the exit work of
// task 51 settles each franchise's obligations under its own rules).
// A withdrawal refund on a partly paid invoice also requests the credit
// note of the unpaid rest (refund-credit-notes.ts), and a succeeded refund
// tells the student (refund-notices.ts).

interface RefundRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  payment_id: string;
  invoice_id: string;
  amount_minor: string;
  currency: string;
  reason_code: Refund['reasonCode'];
  withdrawn_on: string | null;
  term_starts_on: string | null;
  term_ends_on: string | null;
  rule_version_id: string | null;
  entitlement_minor: string;
  allowance_minor: string;
  status: Refund['status'];
  requested_by: string;
  decided_by: string | null;
  refund_date: string | null;
  journal_entry_id: string | null;
  credit_note_id: string | null;
}

const REFUND_COLUMNS = sql`f.id::text, f.tenant_id::text, f.payment_id::text,
  f.invoice_id::text, f.amount_minor::text, f.currency, f.reason_code, f.withdrawn_on::text,
  f.term_starts_on::text, f.term_ends_on::text, f.rule_version_id::text,
  f.entitlement_minor::text, f.allowance_minor::text, f.status, f.requested_by::text,
  f.decided_by::text, f.refund_date::text, f.journal_entry_id::text,
  (SELECT n.id::text FROM finance.credit_notes n
    WHERE n.tenant_id = f.tenant_id AND n.refund_id = f.id) AS credit_note_id`;

function toRefund(row: RefundRow): Refund {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paymentId: row.payment_id,
    invoiceId: row.invoice_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    reasonCode: row.reason_code,
    withdrawnOn: row.withdrawn_on,
    termStartsOn: row.term_starts_on,
    termEndsOn: row.term_ends_on,
    ruleVersionId: row.rule_version_id,
    entitlementMinor: row.entitlement_minor,
    allowanceMinor: row.allowance_minor,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    refundDate: row.refund_date,
    journalEntryId: row.journal_entry_id,
    creditNoteId: row.credit_note_id,
  };
}

async function readRefundIn(
  tx: ContextTransaction,
  tenantId: string,
  refundId: string,
): Promise<Refund | undefined> {
  const result = await tx.execute<RefundRow>(
    sql`SELECT ${REFUND_COLUMNS} FROM finance.refunds f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${refundId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRefund(row);
}

/** Reads one refund of the book (404 outside it). */
export async function readRefund(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  refundId: string,
): Promise<Refund> {
  const refund = await refundRead(db, caller, (tx) => readRefundIn(tx, tenantId, refundId));
  if (refund === undefined) throw refundProblem(new RefundError('finance.refund_not_found'));
  return refund;
}

/** One page of the book's refunds in id order, optionally of one status. */
export async function listRefunds(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListRefundsQuery,
): Promise<RefundPage> {
  const after = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  const rows = await refundRead(db, caller, async (tx) => {
    const result = await tx.execute<RefundRow>(
      sql`SELECT ${REFUND_COLUMNS} FROM finance.refunds f
           WHERE f.tenant_id = ${tenantId}::uuid
             AND (${query.status ?? null}::text IS NULL OR f.status = ${query.status ?? null})
             AND (${after}::uuid IS NULL OR f.id > ${after}::uuid)
           ORDER BY f.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return pageOf(rows.map(toRefund), query.limit);
}

/** A requested, decided, sent or replayed refund. */
export interface RefundOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly refund: Refund;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<RefundOutcome> {
  return {
    outcome,
    refund: await readRefund(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** The term of a withdrawal: the session of the invoice's tuition intake. */
interface Term {
  readonly startsOn: string;
  readonly endsOn: string;
}

/**
 * The term the payment's tuition belongs to (Decisions 36): every tuition
 * line of the invoice the payment was allocated to must name one and the
 * same intake (fee items by cohort, CMS-FIN-01); its session's first and
 * last days are read from sis in a transaction of their own (D9). Any other
 * shape cannot be pro-rated and is refused.
 */
async function tuitionTerm(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  paymentId: string,
): Promise<Term> {
  const intakes = await refundRead(db, caller, async (tx) => {
    const payment = await tx.execute<{ one: number }>(
      sql`SELECT 1 AS one FROM finance.payments p
           WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${paymentId}::uuid`,
    );
    if (payment.rows.length === 0) throw new RefundError('finance.payment_not_found');
    const result = await tx.execute<{ intake_id: string | null }>(
      sql`SELECT DISTINCT fi.intake_id::text AS intake_id
            FROM finance.payment_allocations a
            JOIN finance.invoice_lines l
              ON l.tenant_id = a.tenant_id AND l.invoice_id = a.invoice_id
             AND l.fee_kind = 'tuition'
            LEFT JOIN finance.fee_items fi
              ON fi.tenant_id = l.fee_tenant_id AND fi.id = l.fee_item_id
           WHERE a.tenant_id = ${tenantId}::uuid AND a.payment_id = ${paymentId}::uuid`,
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

/**
 * Requests a refund of one succeeded payment of the book. The guard refuses
 * a caller without `finance.refund.request`, a refund above the rules or
 * above what is left of the captured amount, and a withdrawal day in the
 * future.
 */
export async function requestRefund(
  db: Database,
  request: FinanceWriteRequest,
  paymentId: string,
  body: RequestRefundRequest,
): Promise<RefundOutcome> {
  const amount = parseMinorUnits(body.amountMinor);
  const term =
    body.reasonCode === 'withdrawal'
      ? await refundRefusalsMapped(() =>
          tuitionTerm(db, request.caller, request.tenantId, paymentId),
        )
      : null;
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.refund' },
    async (tx) => {
      const payment = await tx.execute<{ payer_person_id: string }>(
        sql`SELECT p.payer_person_id::text FROM finance.payments p
             WHERE p.tenant_id = ${request.tenantId}::uuid AND p.id = ${paymentId}::uuid`,
      );
      const payer = payment.rows[0]?.payer_person_id;
      if (payer === undefined) throw new RefundError('finance.payment_not_found');
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.refunds (tenant_id, payment_id, amount_minor, reason_code,
                                         withdrawn_on, term_starts_on, term_ends_on)
            VALUES (${request.tenantId}::uuid, ${paymentId}::uuid, ${amount.toString()}::bigint,
                    ${body.reasonCode}, ${body.withdrawnOn ?? null}::date,
                    ${term?.startsOn ?? null}::date, ${term?.endsOn ?? null}::date)
            RETURNING id::text AS id`,
      );
      const refundId = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.refund.requested',
        targetType: 'finance.refund',
        targetId: refundId,
        reasonCode: body.reasonCode,
        subjectPersonId: payer,
      });
      if (body.reasonCode === 'withdrawal') {
        await requestUnpaidRestCreditNote(tx, request, refundId, payer);
      }
      return { id: refundId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface DecisionRow extends Record<string, unknown> {
  status: Refund['status'];
  payer_person_id: string;
}

/**
 * Approves or rejects a requested refund: a second person after a fresh
 * step-up; the guard refuses the requester, the payer and anyone without
 * `finance.refund.approve`, and checks the limits again. An approved refund
 * goes to the provider after the commit.
 */
export async function decideRefund(
  db: Database,
  provider: PaymentProvider,
  request: FinanceWriteRequest,
  refundId: string,
  action: 'approve' | 'reject',
  now: () => Date,
): Promise<RefundOutcome> {
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.refund' },
    async (tx) => {
      const row = (
        await tx.execute<DecisionRow>(
          sql`SELECT f.status, f.payer_person_id::text FROM finance.refunds f
               WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RefundError('finance.refund_not_found');
      if (row.status !== 'requested') throw new RefundError('finance.refund_decided');
      const status = action === 'approve' ? 'approved' : 'rejected';
      await tx.execute(
        sql`UPDATE finance.refunds f SET status = ${status}
             WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: `finance.refund.${status}`,
        targetType: 'finance.refund',
        targetId: refundId,
        subjectPersonId: row.payer_person_id,
      });
      if (status === 'rejected') {
        await rejectRefundCreditNote(tx, request, refundId, row.payer_person_id, 'refund_rejected');
      }
      return { id: refundId, value: undefined };
    },
  );
  if (action === 'approve') {
    await settleWithProvider(db, provider, request, refundId, now);
  }
  return reread(db, request, outcome);
}

/**
 * Asks the provider again about an approved or sent refund (a provider that
 * was down, or a pending refund): the same refund id, so it is never sent
 * twice. The guard refuses the requester and the payer.
 */
export async function sendRefund(
  db: Database,
  provider: PaymentProvider,
  request: FinanceWriteRequest,
  refundId: string,
  now: () => Date,
): Promise<RefundOutcome> {
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.refund' },
    async (tx) => {
      const row = (
        await tx.execute<{ status: Refund['status']; payer_person_id: string }>(
          sql`SELECT f.status, f.payer_person_id::text FROM finance.refunds f
               WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RefundError('finance.refund_not_found');
      // Who may send is decided before any provider call (task 54 commit
      // review): never the requester or the payer, and only a standard
      // grant of finance.refund.approve on the book.
      await tx.execute(
        sql`SELECT finance.require_refund_sender(${request.tenantId}::uuid, ${refundId}::uuid)`,
      );
      if (row.status !== 'approved' && row.status !== 'sent') {
        throw new RefundError('finance.refund_not_sendable');
      }
      await auditFinanceWrite(tx, request, {
        action: 'finance.refund.send_requested',
        targetType: 'finance.refund',
        targetId: refundId,
        subjectPersonId: row.payer_person_id,
      });
      return { id: refundId, value: undefined };
    },
  );
  await settleWithProvider(db, provider, request, refundId, now);
  return reread(db, request, outcome);
}
