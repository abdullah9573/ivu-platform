import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
} from '../../../../platform/index.js';
import type { Database } from '../../../../platform/index.js';
import { isBillableStudent } from '../../../sis/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import { financeContext, type FinanceWriteRequest } from './finance-access.js';

// A book bills only its own students (Milestone 1 task 28b; owner decision
// 2026-12-24; Q-8; TEN-01, D9). Before an invoice is drafted or issued and
// before a student award is requested, finance asks sis
// (`isBillableStudent()`, its own transaction, the caller's scope) whether
// the person is a student of the book: a franchise book's delivering,
// successor or teach-out student, or, on the HQ book, a student with an
// active program enrollment, made through the franchise whose local
// tuition the HQ book bills (Milestone 2 task 7). Anything else is refused with one fixed code,
// whatever the reason, so the answer never says whether the person is a
// student elsewhere; nothing of the write happens, and the refusal is
// audited on the book's stream in a transaction of its own (SEC-07: ids and
// codes only).

/**
 * True when this exact write already succeeded under its key: a retry
 * replays its stored answer (SRS §19, "Retries are safe"), so it is not
 * checked again, nor reported as a refusal (task 28b domain review). Only an
 * identical request (same route and body hash) counts, so a key reused for
 * another body is checked whatever happens to the stored row (task 28b
 * security review).
 */
export async function isStoredReplay(db: Database, request: FinanceWriteRequest): Promise<boolean> {
  const stored = await withTransactionContext(db, financeContext(request.caller), (tx) =>
    tx.execute<{ one: number }>(
      sql`SELECT 1 AS one FROM finance.idempotency_keys k
           WHERE k.tenant_id = ${request.tenantId}::uuid
             AND k.principal_id = ${request.caller.personId}::uuid
             AND k.key = ${request.idempotency.key}
             AND k.route = ${request.idempotency.route}
             AND k.request_hash = ${request.idempotency.requestHash}`,
    ),
  );
  return stored.rows.length > 0;
}

/** What the refused write was. */
export type BilledStudentAction =
  'finance.invoice.draft' | 'finance.invoice.issue' | 'finance.student_award.request';

/**
 * Refuses (422 `finance.billed_person_not_student`, audited) unless the
 * request's book may bill `personId` from the fees of `feeTenantId` (the
 * book's own, or on the HQ book a franchise's local tuition). Call it
 * before the write's own transaction.
 */
export async function requireBillableStudent(
  db: Database,
  request: FinanceWriteRequest,
  personId: string,
  feeTenantId: string,
  action: BilledStudentAction,
): Promise<void> {
  const context = financeContext(request.caller);
  if (await isStoredReplay(db, request)) return;
  if (await isBillableStudent(db, context, personId, request.tenantId, feeTenantId)) return;
  const correlationId = getCorrelationId();
  await withTransactionContext(db, context, (tx) =>
    writeAuditEvent(tx, {
      tenantId: request.tenantId,
      occurredAt: new Date(),
      category: 'finance',
      action: `${action}.refused`,
      outcome: 'failure',
      severity: 'info',
      actor: { type: 'person', id: request.caller.personId },
      target: { type: 'core.tenant', id: request.tenantId, tenantId: request.tenantId },
      route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
      reasonCode: 'billed_person_not_student',
      ...(correlationId === undefined ? {} : { correlationId }),
    }),
  );
  throw new BillingError('finance.billed_person_not_student');
}
