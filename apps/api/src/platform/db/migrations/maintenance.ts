import type pg from 'pg';
import { OUTBOX_KEEP_DAYS } from '../../outbox/retention.js';

// Owner-run outbox partition maintenance (database design D10; review S2,
// open question Q5 of task 10). Used by db:maintain and, after the post
// phase, by db:migrate, so local partitions never run out. pg_cron runs the
// same SQL as the owner in AWS (Milestone 1 task 10).

/** How long published outbox partitions are kept, as an SQL interval. */
export const OUTBOX_KEEP = `${OUTBOX_KEEP_DAYS} days`;
/** At most this many single-partition drops per run. */
const MAX_DROPS = 100;
const LOCK_NOT_AVAILABLE = '55P03';

/** What one maintenance run did. */
export interface OutboxMaintenanceResult {
  /** False when core.maintain_outbox() does not exist yet (before the post phase). */
  readonly ran: boolean;
  readonly dropped: number;
  /** Old partitions kept because their locks stayed busy (review R2-D3). */
  readonly skipped: number;
  /** True when a lock was busy; the run stopped early and is safe to repeat. */
  readonly lockBusy: boolean;
}

/**
 * Makes outbox partitions ahead, guards them, then drops published ones one
 * per transaction (each call is its own autocommit statement), so the parent
 * lock is held for one drop at a time. Every lock wait is capped at 2 s; a
 * busy lock ends the run without failing it.
 */
export async function maintainOutbox(client: pg.Client): Promise<OutboxMaintenanceResult> {
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT pg_catalog.to_regprocedure('core.maintain_outbox(interval)') IS NOT NULL AS present",
  );
  if (rows[0]?.present !== true) {
    return { ran: false, dropped: 0, skipped: 0, lockBusy: false };
  }
  await client.query("SET lock_timeout = '2s'");
  let dropped = 0;
  let skipped = 0;
  try {
    const first = await client.query<{ dropped: number; skipped: number }>(
      'SELECT dropped, skipped FROM core.maintain_outbox($1::interval)',
      [OUTBOX_KEEP],
    );
    dropped += first.rows[0]?.dropped ?? 0;
    skipped = first.rows[0]?.skipped ?? 0;
    for (let call = 0; call < MAX_DROPS && dropped > 0 && skipped === 0; call += 1) {
      const next = await client.query<{ dropped: number; skipped: number }>(
        'SELECT dropped, skipped FROM core.drop_published_outbox_partitions($1::interval, 1)',
        [OUTBOX_KEEP],
      );
      const count = next.rows[0]?.dropped ?? 0;
      skipped = next.rows[0]?.skipped ?? 0;
      if (count === 0) break;
      dropped += count;
    }
    return { ran: true, dropped, skipped, lockBusy: skipped > 0 };
  } catch (error) {
    if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
      return { ran: true, dropped, skipped, lockBusy: true };
    }
    throw error;
  } finally {
    await client.query('RESET lock_timeout');
  }
}
