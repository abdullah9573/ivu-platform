import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The deposit of an intake and which deposits are paid (Milestone 2 task 5;
// Q-8, Decisions 55; CMS-FIN-01, CMS-FIN-02): finance's module interface for
// admissions, and the deposit invoice's own check. Both read through
// definers owned by fn_finance_deposits (migration 20270114000200), each in
// a transaction of its own (D9). Money is exact: minor units as strings.

/** The deposit an intake asks for: HQ's approved deposit fee item in force. */
export interface IntakeDeposit {
  readonly feeScheduleVersionId: string;
  readonly feeItemId: string;
  readonly currency: string;
  readonly amountMinor: string;
}

/**
 * The deposit `intakeId` asks for on the civil day `on` (`YYYY-MM-DD`;
 * undefined: today by the database's clock, which also dates offers), or
 * undefined when it asks for none (the default: no deposit item in HQ's
 * approved fee version in force).
 */
export async function readIntakeDeposit(
  db: Database,
  context: TransactionContext,
  intakeId: string,
  on?: string,
): Promise<IntakeDeposit | undefined> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      fee_schedule_version_id: string;
      fee_item_id: string;
      currency: string;
      amount_minor: string;
    }>(
      sql`SELECT d.fee_schedule_version_id::text, d.fee_item_id::text, d.currency,
                 d.amount_minor::text
            FROM finance.intake_deposit(${intakeId}::uuid, ${on ?? null}::date) d`,
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : {
          feeScheduleVersionId: row.fee_schedule_version_id,
          feeItemId: row.fee_item_id,
          currency: row.currency,
          amountMinor: row.amount_minor,
        };
  });
}

/** Conditions asked about per call (the definer's limit). */
export const PAID_DEPOSIT_BATCH = 500;

/** The state of a deposit condition's issued invoice. */
export interface DepositInvoiceState {
  /** Paid in full by hosted-checkout payments (less issued credit notes). */
  readonly paid: boolean;
  /** Some hosted-checkout payment is allocated to it. */
  readonly received: boolean;
  /** Its due date (or last installment's) is today or past. */
  readonly due: boolean;
}

/**
 * The issued deposit invoice's state of each of `conditionIds` (at most
 * PAID_DEPOSIT_BATCH); a condition without an issued deposit invoice has no
 * entry. Payments come only from the verified provider webhook (task 31).
 */
export async function readDepositInvoiceStates(
  db: Database,
  context: TransactionContext,
  conditionIds: readonly string[],
): Promise<Map<string, DepositInvoiceState>> {
  if (conditionIds.length === 0) return new Map();
  if (conditionIds.length > PAID_DEPOSIT_BATCH) throw new Error('finance.request_invalid');
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      condition_id: string;
      paid: boolean;
      received: boolean;
      due: boolean;
    }>(
      sql`SELECT s.condition_id::text, s.paid, s.received, s.due
            FROM finance.deposit_invoice_states(${`{${conditionIds.join(',')}}`}::uuid[]) s`,
    );
    return new Map(
      result.rows.map((row) => [
        row.condition_id,
        { paid: row.paid, received: row.received, due: row.due },
      ]),
    );
  });
}

/** Of `conditionIds`, those whose deposit invoice is paid in full by hosted checkout. */
export async function readPaidDepositConditions(
  db: Database,
  context: TransactionContext,
  conditionIds: readonly string[],
): Promise<Set<string>> {
  const states = await readDepositInvoiceStates(db, context, conditionIds);
  return new Set([...states].filter(([, state]) => state.paid).map(([id]) => id));
}
