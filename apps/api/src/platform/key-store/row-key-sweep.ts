import type pg from 'pg';
import type { AlertSink } from '../alerts/alerts.js';
import type { PersonalDataKeyStore } from './key-store.js';

// Retention sweeps that destroy rows' own data keys (Milestone 1 task 67c;
// SRS SEC-08; database design D14 crypto-shredding). A module's definers do
// the deciding: `list` pages through the rows due under their retention rule
// (keyset pages, so rows a legal hold keeps never block the others), and
// `destroy` re-checks one row (rule, hold, not done before), records its
// destruction and returns the key id, or NULL. Each row runs in its own
// transaction: the key is destroyed before the commit, so a failed
// destruction rolls the record back and the next run tries again; a commit
// that fails after the destruction leaves a row the next run destroys again
// (destroying a key twice is harmless). A failure never stops the others and
// raises one alert (a count only, never an id or a value).

/** One module's sweep: two definer calls run as app_worker. */
export interface RowKeySweep {
  /** For the alert source, e.g. `sis`. */
  readonly source: string;
  /** The alert code when a destruction fails. */
  readonly failureCode: string;
  /**
   * The page query: parameters are the last key's columns (NULL for the
   * first page), then the page size; returns the key columns in order.
   */
  readonly list: string;
  /** The destroy call: parameters are the key columns; returns `dek_id`. */
  readonly destroy: string;
  /** How many columns a row's key has. */
  readonly keyWidth: number;
}

/** What a sweep did. */
export interface RowKeySweepResult {
  readonly destroyed: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Rows per page. */
export const ROW_KEY_SWEEP_PAGE = 200;
/** Pages per run; a longer backlog continues in the next run. */
const MAX_PAGES = 50;

async function destroyOne(
  pool: pg.Pool,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  sweep: RowKeySweep,
  key: readonly unknown[],
): Promise<'destroyed' | 'skipped' | 'failed'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ dek_id: string | null }>(sweep.destroy, [...key]);
    const dekId = result.rows[0]?.dek_id ?? null;
    if (dekId !== null) await keyStore.destroyDataKey(dekId);
    await client.query('COMMIT');
    return dekId === null ? 'skipped' : 'destroyed';
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return 'failed';
  } finally {
    client.release();
  }
}

/** Runs one sweep over every due row, one transaction per row. */
export async function runRowKeySweep(
  pool: pg.Pool,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  sweep: RowKeySweep,
  alert?: AlertSink,
  pageSize = ROW_KEY_SWEEP_PAGE,
): Promise<RowKeySweepResult> {
  const counts = { destroyed: 0, skipped: 0, failed: 0 };
  let after: readonly unknown[] = Array.from({ length: sweep.keyWidth }, () => null);
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { rows } = await pool.query<unknown[]>({
      text: sweep.list,
      values: [...after, pageSize],
      rowMode: 'array',
    });
    for (const key of rows) counts[await destroyOne(pool, keyStore, sweep, key)] += 1;
    if (rows.length < pageSize) break;
    after = rows[rows.length - 1]!;
  }
  if (counts.failed > 0) {
    alert?.({
      source: sweep.source,
      code: sweep.failureCode,
      subject: String(counts.failed),
      message: 'retention key destructions failed; the next run tries again',
    });
  }
  return counts;
}
