import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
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
    for (const conditionId of paid) {
      await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
        const result = await tx.execute<{ application_id: string | null }>(
          sql`SELECT admissions.meet_deposit_condition(${conditionId}::uuid)::text
                     AS application_id`,
        );
        const applicationId = result.rows[0]?.application_id ?? null;
        if (applicationId === null) return;
        await auditOffer(tx, {
          tenantId: HQ_TENANT_ID,
          actor: { type: 'system' },
          action: 'admissions.offer_condition.met',
          applicationId,
          reasonCode: 'deposit_paid',
          target: { type: 'admissions.offer_condition', id: conditionId },
        });
        met += 1;
      });
    }
    if (pending.length < batchSize) {
      after = null;
      break;
    }
    after = pending[pending.length - 1]!;
  }
  cursor.after = after;
  return met;
}

/**
 * Fails, unpaid, the deposits still pending 30 days after their offer was
 * accepted (admissions.fail_overdue_deposits(); decision log 2026-12-26, for
 * owner review), one batch per transaction with a system audit event each,
 * so the counsellor may withdraw the offer. Returns how many failed.
 */
export async function failOverdueDeposits(db: Database, batchSize = 100): Promise<number> {
  let failed = 0;
  for (let batch = 0; batch < MAX_DEPOSIT_BATCHES; batch += 1) {
    const count = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ condition_id: string; application_id: string }>(
        sql`SELECT f.condition_id::text, f.application_id::text
              FROM admissions.fail_overdue_deposits(${batchSize}::integer) f`,
      );
      for (const row of result.rows) {
        await auditOffer(tx, {
          tenantId: HQ_TENANT_ID,
          actor: { type: 'system' },
          action: 'admissions.offer_condition.failed',
          applicationId: row.application_id,
          reasonCode: 'deposit_unpaid',
          target: { type: 'admissions.offer_condition', id: row.condition_id },
        });
      }
      return result.rows.length;
    });
    failed += count;
    if (count < batchSize) break;
  }
  return failed;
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
    },
  };
}
