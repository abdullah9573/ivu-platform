import { MANAGED_SCHEMAS } from '../schemas.js';
import { partmanPresent, type CheckFinding, type Queryable } from './check-support.js';

// The partition checks of database design D8 and D10 (threat model AUD-1,
// PG-11): partitions made ahead, truncate guards, retention and long
// transactions that hold back the xid8 horizon.

/** UUIDv7 bounds outside these years are not time-based partition bounds. */
const MIN_PARTITION_TIME = Date.UTC(2000, 0, 1);
const MAX_PARTITION_TIME = Date.UTC(2200, 0, 1);
const RANGE_BOUND =
  /FROM \('([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'\) TO \('([0-9a-f-]{36})'\)/;

function uuidv7Millis(id: string): number {
  return Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
}

/**
 * The start times of each parent's partitions, or null for a parent with a
 * partition that is not time-based (such a parent is never reported).
 */
function partitionStarts(
  rows: readonly { parent: string; bound: string }[],
): Map<string, number[] | null> {
  const starts = new Map<string, number[] | null>();
  for (const row of rows) {
    const match = RANGE_BOUND.exec(row.bound);
    const start = match === null ? Number.NaN : uuidv7Millis(match[1]!);
    const timeBased =
      Number.isFinite(start) && start >= MIN_PARTITION_TIME && start <= MAX_PARTITION_TIME;
    const known = starts.get(row.parent);
    if (!timeBased || known === null) {
      starts.set(row.parent, null);
    } else {
      starts.set(row.parent, [...(known ?? []), start]);
    }
  }
  return starts;
}

/**
 * D10: every table partitioned by UUIDv7 range keeps future partitions made
 * ahead. pg_partman premakes 4; this reports a table with fewer than
 * `minimumAhead` (default 3, so it alerts at 2 or fewer) partitions that
 * start after `now`. A missing partition makes audit and outbox inserts fail.
 * For CI and the scheduled maintenance alert; needs only the catalog.
 */
export async function findPartitionShortfall(
  db: Queryable,
  options: { now?: Date; minimumAhead?: number; schemas?: readonly string[] } = {},
): Promise<CheckFinding[]> {
  const now = (options.now ?? new Date()).getTime();
  const minimumAhead = options.minimumAhead ?? 3;
  const { rows } = await db.query<{ parent: string; bound: string }>(
    `SELECT pn.nspname || '.' || p.relname AS parent,
            pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound
       FROM pg_catalog.pg_inherits i
       JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
       JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace
       JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
       JOIN pg_catalog.pg_partitioned_table pt ON pt.partrelid = p.oid
      WHERE p.relkind = 'p' AND pt.partstrat = 'r' AND pn.nspname = ANY($1::text[])`,
    [options.schemas ?? MANAGED_SCHEMAS],
  );
  const findings: CheckFinding[] = [];
  const starts = partitionStarts(rows);
  for (const [parent, list] of [...starts].sort(([a], [b]) => a.localeCompare(b))) {
    if (list === null) continue;
    const ahead = list.filter((start) => start > now).length;
    if (ahead < minimumAhead) {
      findings.push({
        check: 'partitions-ahead',
        subject: parent,
        message: `only ${ahead} future partition(s); at least ${minimumAhead} are required (D10)`,
      });
    }
  }
  return findings;
}

/**
 * D8 / D10: an append-only partitioned table refuses TRUNCATE with a
 * statement-level trigger, which PostgreSQL does not clone to partitions. So
 * every child partition of a table that has one must carry its own, or a
 * TRUNCATE of one partition would erase rows (audit.add_truncate_guards()).
 */
export async function checkPartitionTruncateGuards(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ child: string }>(
    `SELECT cn.nspname || '.' || c.relname AS child
       FROM pg_catalog.pg_inherits i
       JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
       JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace
       JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
       JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
      WHERE p.relkind = 'p' AND pn.nspname = ANY($1::text[])
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                     WHERE t.tgrelid = p.oid AND NOT t.tgisinternal AND (t.tgtype & 32) <> 0)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                         WHERE t.tgrelid = c.oid AND NOT t.tgisinternal
                           AND (t.tgtype & 32) <> 0 AND t.tgenabled IN ('O', 'A'))
      ORDER BY 1`,
    [schemas],
  );
  return rows.map((row) => ({
    check: 'partition-truncate-guard',
    subject: row.child,
    message: 'child partition of an append-only table has no enabled BEFORE TRUNCATE trigger',
  }));
}

/**
 * Partition sets whose partitions pg_partman must never drop by itself:
 * audit partitions go only when sealed and archived, outbox partitions only
 * when every relay cursor is past them (core.drop_published_outbox_partitions).
 */
export const NO_RETENTION_PARTITION_SETS: readonly string[] = [
  'audit.events',
  'audit.chain_entries',
  'core.outbox',
];

/**
 * D10 / threat model AUD-1: audit partitions are dropped only after they are
 * sealed and archived, and outbox partitions only after every relay is past
 * them, each by a reviewed job, never by pg_partman retention. Fails when
 * `partman.part_config.retention` is set for one of these partition sets, or
 * when an existing parent is not registered with pg_partman at all (its
 * partitions would then never be made ahead). Skipped without pg_partman.
 * The check code `audit-partition-retention` is kept for existing alerts.
 */
export async function checkAuditPartitionRetention(
  db: Queryable,
  parents: readonly string[] = NO_RETENTION_PARTITION_SETS,
): Promise<CheckFinding[]> {
  if (!(await partmanPresent(db))) return [];
  const { rows } = await db.query<{
    parent: string;
    retention: string | null;
    registered: boolean;
  }>(
    `SELECT p.parent, pc.retention, pc.parent_table IS NOT NULL AS registered
       FROM unnest($1::text[]) AS p (parent)
       LEFT JOIN partman.part_config pc ON pc.parent_table = p.parent
      WHERE pg_catalog.to_regclass(p.parent) IS NOT NULL
      ORDER BY 1`,
    [parents],
  );
  const findings: CheckFinding[] = [];
  for (const row of rows) {
    if (!row.registered) {
      findings.push({
        check: 'audit-partition-retention',
        subject: row.parent,
        message: 'not registered with pg_partman, so no partitions are made ahead (D10)',
      });
    } else if (row.retention !== null) {
      findings.push({
        check: 'audit-partition-retention',
        subject: row.parent,
        message:
          'pg_partman retention is set; these partitions drop only through their reviewed job (D10)',
      });
    }
  }
  return findings;
}

/**
 * PG-11: transactions open longer than the threshold (default 5 minutes)
 * hold back the xid8 horizon that the audit sealer and outbox relays read.
 * For the scheduled alert (task 10). The monitoring login needs to see other
 * roles' sessions (pg_stat_activity), which task 10 decides. Never returns
 * query text: it may hold personal data.
 */
export async function findLongTransactions(
  db: Queryable,
  thresholdMs = 300_000,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{
    pid: number;
    role: string | null;
    seconds: number;
    state: string | null;
  }>(
    `SELECT pid, usename AS role, state,
            floor(extract(epoch FROM (now() - xact_start)))::int AS seconds
       FROM pg_catalog.pg_stat_activity
      WHERE xact_start IS NOT NULL
        AND pid <> pg_catalog.pg_backend_pid()
        AND now() - xact_start > $1::int * interval '1 millisecond'
      ORDER BY xact_start`,
    [Math.trunc(thresholdMs)],
  );
  return rows.map((row) => ({
    check: 'long-transaction',
    subject: `pid ${row.pid}`,
    message: `${row.role ?? 'unknown role'} has had a transaction open for ${row.seconds} s (state ${row.state ?? 'unknown'})`,
  }));
}
