import type { AlertSink } from '../alerts/alerts.js';
import { OUTBOX_KEEP_MS } from '../outbox/retention.js';
import {
  findChildPartitionGrants,
  findPartitionShortfall,
  type CheckFinding,
  type Queryable,
} from '../db/checks/database-checks.js';

// Scheduled database checks that the worker runs (database design D3, D10;
// threat model PG-7; Milestone 0 tasks 7 and 10). Both read only the system
// catalog (pg_class, pg_attribute, pg_inherits), which every login may read,
// so they run as app_worker without any extra right.

function raise(alert: AlertSink, findings: readonly CheckFinding[]): number {
  for (const finding of findings) {
    alert({
      source: 'database',
      code: finding.check,
      subject: finding.subject,
      message: finding.message,
    });
  }
  return findings.length;
}

/**
 * PG-7 (hourly, and after partition maintenance): any grant on a child
 * partition is an alert, because RLS on the parent does not apply when a
 * child is queried directly. Returns the number of findings.
 */
export async function alertOnChildPartitionGrants(
  db: Queryable,
  alert: AlertSink,
): Promise<number> {
  return raise(alert, await findChildPartitionGrants(db));
}

/**
 * D10 (hourly): a partitioned table with 2 or fewer future partitions is an
 * alert; without them, audit and outbox inserts would fail.
 */
export async function alertOnPartitionShortfall(
  db: Queryable,
  alert: AlertSink,
  now: Date = new Date(),
): Promise<number> {
  return raise(alert, await findPartitionShortfall(db, { now }));
}

/** Outbox partitions older than keep + this are an alert (review R2-D3). */
const STALE_GRACE_MS = 2 * 86_400_000;
const UPPER_BOUND = /TO \('([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'\)/;

/**
 * D10, review R2-D3: published outbox partitions are dropped by the owner's
 * maintenance; when the oldest one ends more than the keep period plus 2
 * days ago, maintenance is not running, its locks keep failing, or a relay
 * is behind. Alerts `outbox-partitions-not-dropped` once per run with the
 * count. Reads only the catalog. Returns the number of stale partitions.
 */
export async function alertOnStaleOutboxPartitions(
  db: Queryable,
  alert: AlertSink,
  now: Date = new Date(),
  keepMs: number = OUTBOX_KEEP_MS,
): Promise<number> {
  const { rows } = await db.query<{ bound: string }>(
    `SELECT pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound
       FROM pg_catalog.pg_inherits i
       JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = pg_catalog.to_regclass('core.outbox')`,
  );
  const limit = now.getTime() - keepMs - STALE_GRACE_MS;
  const stale = rows.filter((row) => {
    const match = UPPER_BOUND.exec(row.bound);
    if (match === null) return false;
    const end = Number.parseInt(match[1]!.replace(/-/g, '').slice(0, 12), 16);
    return end < limit;
  }).length;
  if (stale > 0) {
    alert({
      source: 'database',
      code: 'outbox-partitions-not-dropped',
      subject: 'core.outbox',
      message: `${stale} outbox partition(s) are past the keep period plus 2 days; check db:maintain or pg_cron and the relay cursors`,
    });
  }
  return stale;
}
