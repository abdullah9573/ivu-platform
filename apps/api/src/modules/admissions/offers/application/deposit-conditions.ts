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
  readIntakeDeposit,
  readPaidDepositConditions,
} from '../../../finance/index.js';
import { WORKER_CONTEXT, auditOffer } from './offer-access.js';

// The deposit offer condition (Milestone 2 task 5; Q-8, Decisions 55;
// CMS-ADM-04, CMS-FIN-01, CMS-FIN-02; migrations 20270114000100 and
// 20270114000200). An intake asks for a deposit when HQ's approved fee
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
  batchSize = PAID_DEPOSIT_BATCH,
): Promise<number> {
  let met = 0;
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
    met += (await eachCondition(db, paid, meetOne)).done;
    if (pending.length < batchSize) {
      after = null;
      break;
    }
    after = pending[pending.length - 1]!;
  }
  cursor.after = after;
  return met;
}

/** Runs one condition's step in its own transaction; a failure is counted, never stops the rest. */
async function eachCondition(
  db: Database,
  ids: Iterable<string>,
  step: (tx: ContextTransaction, conditionId: string) => Promise<boolean>,
): Promise<{ done: number; failed: number }> {
  const counts = { done: 0, failed: 0 };
  for (const conditionId of ids) {
    try {
      const done = await withTransactionContext(db, WORKER_CONTEXT, (tx) => step(tx, conditionId));
      if (done) counts.done += 1;
    } catch {
      counts.failed += 1;
    }
  }
  return counts;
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
 * accepted (decision log 2026-12-26, for owner review), so the counsellor
 * may withdraw the offer: the overdue ids, then finance asked about exactly
 * those (its own transaction), then the paid ones met and only the others
 * failed, each in its own transaction with its audit event. A payment
 * posted between the steps is met, never failed; one that lands after the
 * failure is still met while the offer stays accepted. Returns how many
 * failed.
 */
export async function failOverdueDeposits(db: Database, batchSize = 100): Promise<number> {
  const overdue = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<{ condition_id: string }>(
      sql`SELECT o.condition_id::text
            FROM admissions.overdue_deposit_conditions(${batchSize}::integer) o`,
    );
    return result.rows.map((row) => row.condition_id);
  });
  const paid = await readPaidDepositConditions(db, WORKER_CONTEXT, overdue);
  await eachCondition(db, paid, meetOne);
  const unpaid = overdue.filter((id) => !paid.has(id));
  return (await eachCondition(db, unpaid, failOne)).done;
}

/**
 * Raises one alert (a count, never an id) when a deposit of an offer that
 * ended in the last 30 days was paid anyway, a checkout opened before the
 * offer ended: finance refunds it (task 54), so no payment is kept for a
 * lost offer. Returns how many it found.
 */
export async function alertPaidEndedDeposits(db: Database, alert: AlertSink): Promise<number> {
  const ended = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<{ condition_id: string }>(
      sql`SELECT e.condition_id::text
            FROM admissions.ended_deposit_conditions(${PAID_DEPOSIT_BATCH}::integer) e`,
    );
    return result.rows.map((row) => row.condition_id);
  });
  const paid = await readPaidDepositConditions(db, WORKER_CONTEXT, ended);
  if (paid.size > 0) {
    alert({
      source: 'admissions',
      code: 'deposit-paid-for-ended-offer',
      subject: String(paid.size),
      message: 'deposits were paid for offers that ended; refund them through finance (task 54)',
    });
  }
  return paid.size;
}

/** The scheduled task of the admissions job set (every five minutes): paid, then overdue. */
export function depositConditionTask(context: Parameters<ModuleJobSet['build']>[0]): ScheduledTask {
  const cursor: DepositCursor = { after: null };
  return {
    name: 'admissions-deposit-conditions',
    everyMs: 5 * 60 * 1000,
    run: async () => {
      // Paid ones first, so a deposit paid on its last day is met, not failed.
      await meetPaidDeposits(context.db, cursor);
      await failOverdueDeposits(context.db);
      await alertPaidEndedDeposits(context.db, context.alert);
    },
  };
}
