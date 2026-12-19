// How long published outbox partitions are kept (database design D10;
// decision log 2026-12-19). One constant for the owner's drop
// (db/migrations/maintenance.ts) and the worker's stale-partition alert
// (monitoring/database-alerts.ts), so the two never disagree (review R3-7).

/** Days a published outbox partition is kept before it may be dropped. */
export const OUTBOX_KEEP_DAYS = 3;

/** The same period in milliseconds. */
export const OUTBOX_KEEP_MS = OUTBOX_KEEP_DAYS * 86_400_000;
