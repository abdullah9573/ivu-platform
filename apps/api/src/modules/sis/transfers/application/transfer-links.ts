import type pg from 'pg';

// The repair of the transfer link move (Milestone 1 task 30; security
// review; migration 20261230900300): sis.repair_transfer_links() closes a
// `delivering` or `successor` link of a tenant a completed transfer left
// once that tenant serves no program of the student, for example after a
// race the student lock missed. completeDueTransfers() completes the
// approved transfers whose effective day has come. The worker runs both.

/** Links checked per call of the repair. */
export const TRANSFER_LINK_BATCH = 200;

/** At most this many batches per run. */
const MAX_TRANSFER_LINK_BATCHES = 20;

/**
 * Runs the repair in batches, each call its own transaction (the advisory
 * locks it takes end with it); returns how many links it closed.
 */
export async function repairTransferLinks(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = TRANSFER_LINK_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_TRANSFER_LINK_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ closed: number }>(
      'SELECT sis.repair_transfer_links($1::int) AS closed',
      [batchSize],
    );
    const closed = Number(rows[0]?.closed ?? 0);
    total += closed;
    if (closed < batchSize) break;
  }
  return total;
}

/** Transfers completed per call. */
export const TRANSFER_COMPLETION_BATCH = 100;

/**
 * Completes the approved transfers whose effective day has come
 * (sis.complete_due_transfers(), OPS-06 "with effective dates"), in
 * batches, each call its own transaction; returns how many it completed.
 */
export async function completeDueTransfers(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = TRANSFER_COMPLETION_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_TRANSFER_LINK_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ completed: number }>(
      'SELECT sis.complete_due_transfers($1::int) AS completed',
      [batchSize],
    );
    const completed = Number(rows[0]?.completed ?? 0);
    total += completed;
    if (completed < batchSize) break;
  }
  return total;
}
