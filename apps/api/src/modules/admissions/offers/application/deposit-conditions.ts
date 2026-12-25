import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type ModuleJobSet,
  type ScheduledTask,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  PAID_DEPOSIT_BATCH,
  readDepositInvoiceStates,
  readIntakeDeposit,
  readPaidDepositConditions,
} from '../../../finance/index.js';
import { WORKER_CONTEXT, auditOffer } from './offer-access.js';

// The deposit offer condition (Milestone 2 task 5; Q-8, Decisions 55;
// CMS-ADM-04, CMS-FIN-01, CMS-FIN-02; migrations 20270145000100 and
// 20270145000200). An intake asks for a deposit when HQ's approved fee
// version in force holds a deposit item for it (finance decides, asked in
// its own transaction, D9); its offers then carry the condition `deposit`.
// The worker meets it once finance reports the deposit invoice paid through
// hosted checkout: no client and no counsellor can mark it met.

/**
 * Whether an offer on `applicationId` must carry the deposit condition: the
 * application's intake asks for a deposit today (by the database's clock,
 * which also dates the offer). Read in the counsellor's scope, then finance
 * in a transaction of its own.
 */
export async function offerNeedsDeposit(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<boolean> {
  const intakeId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ intake_id: string }>(
      sql`SELECT a.intake_id::text FROM admissions.applications a
           WHERE a.id = ${applicationId}::uuid`,
    );
    return result.rows[0]?.intake_id;
  });
  // No visible application: admissions.issue_offer_v2() refuses it anyway.
  if (intakeId === undefined) return false;
  return (await readIntakeDeposit(db, context, intakeId)) !== undefined;
}

/** What finance needs to bill a deposit: the applicant, the intake and the offer's day. */
export interface DepositBillingFacts {
  readonly personId: string;
  readonly intakeId: string;
  /** The UTC day the offer was issued (`YYYY-MM-DD`): the deposit's price day. */
  readonly offerIssuedOn: string;
}

/**
 * The applicant and intake of a pending deposit condition of an accepted
 * offer, or undefined (any other condition, or none): admissions' module
 * interface for the deposit invoice (D9, its own transaction).
 */
export async function readDepositBillingFacts(
  db: Database,
  context: TransactionContext,
  conditionId: string,
): Promise<DepositBillingFacts | undefined> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      person_id: string;
      intake_id: string;
      offer_issued_on: string;
    }>(
      sql`SELECT f.person_id::text, f.intake_id::text, f.offer_issued_on::text
            FROM admissions.deposit_billing_facts(${conditionId}::uuid) f`,
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : { personId: row.person_id, intakeId: row.intake_id, offerIssuedOn: row.offer_issued_on };
  });
}

/** At most this many batches per run, so one run stays short. */
const MAX_DEPOSIT_BATCHES = 20;

/** Where a run of the deposit job stopped: the next run starts after it. */
export interface DepositCursor {
  after: string | null;
}

/**
 * Meets every pending deposit condition whose invoice finance reports paid:
 * the pending ids, then finance (its own transaction), then each condition
 * in its own transaction with its audit event (a system event on the HQ
 * stream, ids only). A condition met before is skipped by the definer, so a
 * replayed webhook or a second run meets nothing twice. A run reads at most
 * MAX_DEPOSIT_BATCHES pages and the next one continues from `cursor`, so a
 * long backlog of unpaid deposits never hides a paid one. Returns how many
 * it met.
 */
export async function meetPaidDeposits(
  db: Database,
  cursor: DepositCursor = { after: null },
  alert?: AlertSink,
  batchSize = PAID_DEPOSIT_BATCH,
): Promise<number> {
  const counts: StepCounts = { done: 0, failed: [] };
  let after = cursor.after;
  for (let batch = 0; batch < MAX_DEPOSIT_BATCHES; batch += 1) {
    const pending: string[] = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ condition_id: string }>(
        sql`SELECT p.condition_id::text
              FROM admissions.pending_deposit_conditions(${after}::uuid, ${batchSize}::integer) p`,
      );
      return result.rows.map((row) => row.condition_id);
    });
    const paid = await readPaidDepositConditions(db, WORKER_CONTEXT, pending);
    await eachCondition(db, paid, meetOne, counts);
    if (pending.length < batchSize) {
      after = null;
      break;
    }
    after = pending[pending.length - 1]!;
  }
  cursor.after = after;
  alertFailedSteps(alert, counts, 'deposit-meet-failed');
  return counts.done;
}

/** What a run's per-condition steps did; `failed` holds the ids whose step threw. */
interface StepCounts {
  done: number;
  readonly failed: string[];
}

/**
 * Runs one condition's step in its own transaction; a failure is recorded
 * and never stops the rest (the run raises one alert for them).
 */
async function eachCondition(
  db: Database,
  ids: Iterable<string>,
  step: (tx: ContextTransaction, conditionId: string) => Promise<boolean>,
  counts: StepCounts = { done: 0, failed: [] },
): Promise<StepCounts> {
  for (const conditionId of ids) {
    try {
      const done = await withTransactionContext(db, WORKER_CONTEXT, (tx) => step(tx, conditionId));
      if (done) counts.done += 1;
    } catch {
      counts.failed.push(conditionId);
    }
  }
  return counts;
}

/** One alert for the steps that failed in a run: a count and a code, never an id. */
function alertFailedSteps(alert: AlertSink | undefined, counts: StepCounts, code: string): void {
  if (counts.failed.length === 0) return;
  alert?.({
    source: 'admissions',
    code,
    subject: String(counts.failed.length),
    message: 'deposit condition steps failed; the next run tries them again',
  });
}

/** Meets one paid deposit with its audit event; false when it was not open any more. */
async function meetOne(tx: ContextTransaction, conditionId: string): Promise<boolean> {
  const result = await tx.execute<{ application_id: string | null }>(
    sql`SELECT admissions.meet_deposit_condition(${conditionId}::uuid)::text AS application_id`,
  );
  const applicationId = result.rows[0]?.application_id ?? null;
  if (applicationId === null) return false;
  await auditOffer(tx, {
    tenantId: HQ_TENANT_ID,
    actor: { type: 'system' },
    action: 'admissions.offer_condition.met',
    applicationId,
    reasonCode: 'deposit_paid',
    target: { type: 'admissions.offer_condition', id: conditionId },
  });
  return true;
}

/** Fails one overdue deposit found unpaid, with its audit event; false when it was not open any more. */
async function failOne(tx: ContextTransaction, conditionId: string): Promise<boolean> {
  const result = await tx.execute<{ application_id: string | null }>(
    sql`SELECT admissions.fail_unpaid_deposit(${conditionId}::uuid)::text AS application_id`,
  );
  const applicationId = result.rows[0]?.application_id ?? null;
  if (applicationId === null) return false;
  await auditOffer(tx, {
    tenantId: HQ_TENANT_ID,
    actor: { type: 'system' },
    action: 'admissions.offer_condition.failed',
    applicationId,
    reasonCode: 'deposit_unpaid',
    target: { type: 'admissions.offer_condition', id: conditionId },
  });
  return true;
}

/**
 * Fails, unpaid, the deposits still pending 30 days after their offer was
 * accepted whose issued deposit invoice is due and not paid (decision log
 * 2026-12-26, for owner review), so the counsellor may withdraw the offer:
 * the overdue ids, then finance asked about exactly those (its own
 * transaction), then the paid ones met and only the due, unpaid ones
 * failed, each in its own transaction with its audit event. A deposit never
 * billed, or billed and not yet due, stays pending (an unbilled one raises
 * one alert, so HQ finance bills it). A payment posted between the steps is
 * met, never failed; one that lands after the failure is still met while
 * the offer stays accepted. Returns how many failed.
 */
export async function failOverdueDeposits(
  db: Database,
  alert?: AlertSink,
  batchSize = 100,
): Promise<number> {
  const met: StepCounts = { done: 0, failed: [] };
  const failed: StepCounts = { done: 0, failed: [] };
  // Conditions left as they are this run (step failed, unbilled, not due),
  // so they never hold up the rest.
  const skip: string[] = [];
  let unbilled = 0;
  for (let batch = 0; batch < MAX_DEPOSIT_BATCHES; batch += 1) {
    const overdue = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ condition_id: string }>(
        sql`SELECT o.condition_id::text
              FROM admissions.overdue_deposit_conditions(${`{${skip.join(',')}}`}::uuid[],
                                                         ${batchSize}::integer) o`,
      );
      return result.rows.map((row) => row.condition_id);
    });
    const states = await readDepositInvoiceStates(db, WORKER_CONTEXT, overdue);
    const paid = overdue.filter((id) => states.get(id)?.paid === true);
    const due = overdue.filter((id) => states.get(id)?.due === true && !paid.includes(id));
    unbilled += overdue.filter((id) => !states.has(id)).length;
    skip.push(...overdue.filter((id) => !paid.includes(id) && !due.includes(id)));
    await eachCondition(db, paid, meetOne, met);
    await eachCondition(db, due, failOne, failed);
    skip.push(...met.failed, ...failed.failed);
    if (overdue.length < batchSize) break;
  }
  alertFailedSteps(alert, met, 'deposit-meet-failed');
  alertFailedSteps(alert, failed, 'deposit-fail-failed');
  if (unbilled > 0) {
    alert?.({
      source: 'admissions',
      code: 'deposit-not-billed',
      subject: String(unbilled),
      message: 'accepted offers wait over 30 days for their deposit invoice; HQ finance bills them',
    });
  }
  return failed.done;
}

/**
 * Raises one alert (a count, never an id) for the deposits of offers that
 * ended in the last 180 days (declined, expired or withdrawn) that received
 * a hosted-checkout payment anyway (in full or in part; a checkout opened
 * before the offer ended): finance refunds them (task 54), so no payment is
 * kept for a lost offer. `alerted` holds the conditions already raised by
 * this process, so each is raised once. Returns how many new ones it found.
 */
export async function alertPaidEndedDeposits(
  db: Database,
  alert: AlertSink,
  alerted: Set<string> = new Set(),
): Promise<number> {
  const ended = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<{ condition_id: string }>(
      sql`SELECT e.condition_id::text
            FROM admissions.ended_deposit_conditions(${PAID_DEPOSIT_BATCH}::integer) e`,
    );
    return result.rows.map((row) => row.condition_id);
  });
  const states = await readDepositInvoiceStates(db, WORKER_CONTEXT, ended);
  const fresh = [...states]
    .filter(([id, state]) => state.received && !alerted.has(id))
    .map(([id]) => id);
  if (fresh.length > 0) {
    for (const id of fresh) alerted.add(id);
    alert({
      source: 'admissions',
      code: 'deposit-paid-for-ended-offer',
      subject: String(fresh.length),
      message: 'deposits were paid for offers that ended; refund them through finance (task 54)',
    });
  }
  return fresh.length;
}

/** The scheduled task of the admissions job set (every five minutes): paid, then overdue. */
export function depositConditionTask(context: Parameters<ModuleJobSet['build']>[0]): ScheduledTask {
  const cursor: DepositCursor = { after: null };
  const alerted = new Set<string>();
  return {
    name: 'admissions-deposit-conditions',
    everyMs: 5 * 60 * 1000,
    run: async () => {
      // Paid ones first, so a deposit paid on its last day is met, not failed.
      await meetPaidDeposits(context.db, cursor, context.alert);
      await failOverdueDeposits(context.db, context.alert);
      await alertPaidEndedDeposits(context.db, context.alert, alerted);
    },
  };
}
