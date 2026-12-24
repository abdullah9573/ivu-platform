import {
  getCorrelationId,
  HQ_TENANT_ID,
  withTransactionContext,
  writeAuditEvent,
} from '../../../../platform/index.js';
import type { Database } from '../../../../platform/index.js';
import { readDepositBillingFacts } from '../../../admissions/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import { readIntakeDeposit } from '../../fees/application/intake-deposit.js';
import { isStoredReplay } from './billed-student.js';
import { financeContext, type FinanceWriteRequest } from './finance-access.js';

// Billing an applicant's deposit (Milestone 2 task 5; Q-8, Decisions 55;
// decision log 2026-12-26, decided here). An applicant has no student
// record, so the task 28b check cannot pass; the only invoice that may bill
// one is a deposit invoice: in the HQ book (HQ collects pilot fees, Q-8),
// for the pending deposit condition of the applicant's accepted offer
// (admissions answers, its own transaction, D9), with one line that is the
// intake's deposit item in force (finance.intake_deposit()). Anything else
// is refused with one fixed code and audited on the book's stream in a
// transaction of its own (SEC-07: ids and codes only). The database checks
// the shape again (one deposit line, HQ book, one live invoice per
// condition).

/** What the deposit invoice draft or issue names. */
export interface DepositBilling {
  readonly personId: string;
  readonly conditionId: string;
  /** The draft's fee version and its single line's fee item. */
  readonly feeScheduleVersionId: string;
  readonly feeItemIds: readonly string[];
}

/** The refused write. */
export type BilledDepositAction = 'finance.invoice.draft' | 'finance.invoice.issue';

async function isBillableDeposit(
  db: Database,
  request: FinanceWriteRequest,
  billing: DepositBilling,
): Promise<boolean> {
  if (request.tenantId !== HQ_TENANT_ID || billing.feeItemIds.length !== 1) return false;
  const context = financeContext(request.caller);
  const facts = await readDepositBillingFacts(db, context, billing.conditionId);
  if (facts?.personId !== billing.personId) return false;
  const deposit = await readIntakeDeposit(
    db,
    context,
    facts.intakeId,
    new Date().toISOString().slice(0, 10),
  );
  return (
    deposit !== undefined &&
    deposit.feeScheduleVersionId === billing.feeScheduleVersionId &&
    deposit.feeItemId === billing.feeItemIds[0]
  );
}

/**
 * Refuses (422 `finance.deposit_not_billable`, audited) unless the request
 * may bill this deposit. Call it before the write's own transaction. A
 * retry of a write that already succeeded under its key is not checked
 * again (as task 28b's check).
 */
export async function requireBillableDeposit(
  db: Database,
  request: FinanceWriteRequest,
  billing: DepositBilling,
  action: BilledDepositAction,
): Promise<void> {
  const context = financeContext(request.caller);
  if (await isStoredReplay(db, request)) return;
  if (await isBillableDeposit(db, request, billing)) return;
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
      reasonCode: 'deposit_not_billable',
      ...(correlationId === undefined ? {} : { correlationId }),
    }),
  );
  throw new BillingError('finance.deposit_not_billable');
}
