import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import { WORKER_CONTEXT, auditOffer } from './offer-access.js';

// The worker's expiry of offers past their response window (Milestone 1
// task 27).

/** Offers expired per call; the task repeats until a call expires fewer. */
export const OFFER_EXPIRY_BATCH = 100;

/** At most this many batches per run, so one run stays short. */
const MAX_EXPIRY_BATCHES = 20;

/**
 * Expires issued offers past their response window (admissions.expire_offers()),
 * one batch per transaction, each expiry audited as a system event on the
 * HQ stream in the same transaction; their notices are queued by the
 * definer. Returns how many expired.
 */
export async function expireOffers(db: Database, batchSize = OFFER_EXPIRY_BATCH): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_EXPIRY_BATCHES; batch += 1) {
    const expired = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ offer_id: string; application_id: string }>(
        sql`SELECT e.offer_id::text, e.application_id::text
              FROM admissions.expire_offers(${batchSize}::integer) e`,
      );
      for (const row of result.rows) {
        await auditOffer(tx, {
          tenantId: HQ_TENANT_ID,
          actor: { type: 'system' },
          action: 'admissions.offer.expired',
          applicationId: row.application_id,
        });
      }
      return result.rows.length;
    });
    total += expired;
    if (expired < batchSize) break;
  }
  return total;
}
