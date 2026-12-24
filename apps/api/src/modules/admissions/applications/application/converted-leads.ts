import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Privacy: the leads converted into a person's applications (D14; task 46
// follow-ups).

/**
 * The erasure step of admissions (D14 "Erasure clears every keyed hash
 * too"): clears the blind indexes of every lead converted from the person,
 * in an admissions-only transaction (D9), through the definer that asks
 * privacy whether the approved erasure allows it. Each lead's own key is
 * then pending destruction; the worker's `admissions-converted-lead-shred`
 * task destroys it in its own transaction under the privacy holds lock
 * (durable: a failure is retried, never lost). Safe to repeat.
 */
export async function shredConvertedLeads(
  db: Database,
  context: TransactionContext,
  input: { readonly personId: string; readonly requestId: string },
): Promise<number> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ shredded: number }>(
      sql`SELECT admissions.shred_converted_leads(${input.personId}::uuid,
                                                  ${input.requestId}::uuid) AS shredded`,
    );
    return Number(result.rows[0]?.shredded ?? 0);
  });
}

/**
 * Whether any lead converted from the person still has its key pending
 * destruction (admissions.person_lead_keys_pending(); an admissions-only
 * transaction, D9). Privacy's erasure completes only once none has.
 */
export async function leadKeysPending(
  db: Database,
  context: TransactionContext,
  personId: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ pending: boolean }>(
      sql`SELECT admissions.person_lead_keys_pending(${personId}::uuid) AS pending`,
    );
    return result.rows[0]?.pending === true;
  });
}
