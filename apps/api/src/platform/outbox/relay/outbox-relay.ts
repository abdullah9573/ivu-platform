import type pg from 'pg';
import { ADVISORY_LOCK_KEYS, ADVISORY_LOCK_NAMESPACE } from '../../db/advisory-locks.js';
import { loggingAlertSink, type AlertSink } from '../../alerts/alerts.js';
import { uuidv7Time, type EventPublisher, type OutboxEnvelope } from './event-publisher.js';

// The outbox relay (database design D13; threat model OBX-3, OBX-4). One run,
// in one transaction as app_outbox_relay:
//
// 1. takes the relay lock, or returns `busy` at once (one active relay per
//    database; the lock is transaction-scoped, so it works through a
//    transaction-mode pooler, D21);
// 2. reads its cursor (last_xid, last_id) and the horizon
//    h = pg_snapshot_xmin(pg_current_snapshot()): every transaction below h
//    has ended, so the committed rows with writer_xid < h are complete;
// 3. reads at most `batchSize` rows with (writer_xid, id) > cursor and
//    writer_xid < h, in (writer_xid, id) order. A transaction that started
//    earlier and commits later holds h back until it ends, so its rows are
//    never skipped (a cursor on id alone would skip them);
// 4. publishes them, then moves the cursor over the confirmed prefix only,
//    and commits.
//
// Delivery is at least once: if the commit after a publish fails, the same
// rows are published again, and consumers deduplicate on the event id. The
// SNS standard topic does not keep this order for consumers either, so
// handlers re-read their source row instead of trusting event order.
//
// Retiring a relay: delete its row from core.outbox_relay_state as the owner
// once it will never run again; otherwise its cursor keeps every partition
// it has not passed (core.drop_published_outbox_partitions). The
// transaction holds no xid while it publishes (nothing is written before the
// cursor update), so it never holds back the horizon of the audit sealer or
// of another relay.

/** The relay lock: the two-key form with the IVU namespace (advisory-locks.ts). */
export const OUTBOX_RELAY_LOCK = {
  namespace: ADVISORY_LOCK_NAMESPACE,
  key: ADVISORY_LOCK_KEYS.coreOutboxRelay,
} as const;

/** The cursor before the first event: below every real (writer_xid, id). */
const START_CURSOR = { lastXid: '0', lastId: '00000000-0000-0000-0000-000000000000' } as const;
const RELAY_NAME = /^[a-z][a-z0-9_.-]{0,62}$/;

export interface OutboxRelayOptions {
  /** Cursor name in core.outbox_relay_state, for example `core-sns`. */
  readonly relayName: string;
  readonly publisher: EventPublisher;
  /** Most rows per run. Default 500 (D13). */
  readonly batchSize?: number;
  /** Alert when the oldest unpublished event is older than this. Default 30 s (D16). */
  readonly lagAlertMs?: number;
  /**
   * Wall-clock budget of one publish (default 30 s), well inside the 60 s
   * idle-in-transaction limit of app_outbox_relay (review R2-S1).
   */
  readonly publishBudgetMs?: number;
  readonly alert?: AlertSink;
  /** Injected clock for the lag check. */
  readonly now?: () => Date;
}

export type RelayRunResult =
  | { readonly status: 'busy' }
  | {
      readonly status: 'done';
      readonly published: number;
      /** Rows selected but not confirmed by the publisher (sent again next run). */
      readonly unconfirmed: number;
      readonly cursor: { readonly lastXid: string; readonly lastId: string };
    };

interface OutboxRow {
  tenant_id: string;
  id: string;
  writer_xid: string;
  actor_type: string;
  actor_id: string | null;
  event_type: string;
  schema_version: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, string | number | boolean | null>;
  correlation_id: string | null;
}

function envelope(row: OutboxRow): OutboxEnvelope {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    eventType: row.event_type,
    schemaVersion: Number(row.schema_version),
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    correlationId: row.correlation_id,
    payload: row.payload,
    occurredAt: uuidv7Time(row.id).toISOString(),
  };
}

/** Relays core.outbox to the bus in xid8 horizon order (D13). */
export class OutboxRelay {
  private readonly batchSize: number;
  private readonly lagAlertMs: number;
  private readonly publishBudgetMs: number;
  private readonly alert: AlertSink;
  private readonly now: () => Date;
  /** When the relay first found the lock busy in the current run of busy results. */
  private busySince: number | null = null;
  private busyAlerted = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: OutboxRelayOptions,
  ) {
    if (!RELAY_NAME.test(options.relayName)) {
      throw new Error('relayName must be a short lower-case code');
    }
    this.batchSize = Math.min(5_000, Math.max(1, Math.trunc(options.batchSize ?? 500)));
    this.lagAlertMs = Math.max(1, Math.trunc(options.lagAlertMs ?? 30_000));
    this.publishBudgetMs = Math.min(
      45_000,
      Math.max(1, Math.trunc(options.publishBudgetMs ?? 30_000)),
    );
    this.alert = options.alert ?? loggingAlertSink();
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Runs one relay pass. Safe to call often; a second instance returns
   * `busy`. A lock that stays busy longer than the lag threshold raises
   * `outbox-relay-stuck` (a stuck holder stops publishing, review SF-4).
   */
  async relayOnce(): Promise<RelayRunResult> {
    const result = await this.run();
    if (result.status === 'busy') {
      const now = this.now().getTime();
      this.busySince ??= now;
      if (!this.busyAlerted && now - this.busySince > this.lagAlertMs) {
        this.busyAlerted = true;
        this.alert({
          source: 'outbox',
          code: 'outbox-relay-stuck',
          subject: this.options.relayName,
          message: `the relay lock has been busy for ${Math.round((now - this.busySince) / 1000)} s`,
        });
      }
    } else {
      this.busySince = null;
      this.busyAlerted = false;
    }
    return result;
  }

  private async run(): Promise<RelayRunResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      try {
        const result = await this.relay(client);
        await client.query(result.status === 'done' ? 'COMMIT' : 'ROLLBACK');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } finally {
      client.release();
    }
  }

  /** The relay's saved cursor, or the start of the outbox. */
  private async readCursor(client: pg.PoolClient): Promise<{ lastXid: string; lastId: string }> {
    const { rows: state } = await client.query<{ last_xid: string; last_id: string }>(
      `SELECT s.last_xid::text AS last_xid, s.last_id::text AS last_id
         FROM core.outbox_relay_state s WHERE s.relay_name = $1`,
      [this.options.relayName],
    );
    const cursor =
      state[0] === undefined
        ? START_CURSOR
        : { lastXid: state[0].last_xid, lastId: state[0].last_id };
    return cursor;
  }

  /** The next batch after the cursor, below the horizon of ended transactions. */
  private async pendingRows(
    client: pg.PoolClient,
    cursor: { readonly lastXid: string; readonly lastId: string },
  ): Promise<OutboxRow[]> {
    // After the lock and the cursor, so a relay that committed just before
    // is visible; every xid below the horizon has ended.
    const { rows: horizonRows } = await client.query<{ horizon: string }>(
      'SELECT pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text AS horizon',
    );
    const horizon = horizonRows[0]!.horizon;

    const { rows } = await client.query<OutboxRow>(
      `SELECT o.tenant_id::text AS tenant_id, o.id::text AS id, o.writer_xid::text AS writer_xid,
              o.actor_type, o.actor_id::text AS actor_id, o.event_type,
              o.schema_version::text AS schema_version, o.aggregate_type,
              o.aggregate_id::text AS aggregate_id, o.payload,
              o.correlation_id::text AS correlation_id
         FROM core.outbox o
        WHERE (o.writer_xid, o.id) > ($1::xid8, $2::uuid)
          AND o.writer_xid < $3::xid8
        ORDER BY o.writer_xid, o.id
        LIMIT $4`,
      [cursor.lastXid, cursor.lastId, horizon, this.batchSize],
    );
    return rows;
  }

  /** Alerts when the oldest unpublished event of the batch is older than the limit. */
  private alertLag(rows: readonly OutboxRow[]): void {
    // Rows are in xid order, not time order: the oldest is the smallest id time.
    const oldest = Math.min(...rows.map((row) => uuidv7Time(row.id).getTime()));
    const lag = this.now().getTime() - oldest;
    if (lag > this.lagAlertMs) {
      this.alert({
        source: 'outbox',
        code: 'outbox-lag',
        subject: this.options.relayName,
        message: `the oldest unpublished event is ${Math.round(lag / 1000)} s old`,
      });
    }
  }

  /**
   * Publishes the batch; returns how many leading events were confirmed (0
   * when publishing failed: nothing is confirmed and the batch is sent again).
   */
  private async publishBatch(rows: readonly OutboxRow[]): Promise<number> {
    let confirmed: number;
    try {
      confirmed = await this.options.publisher.publish(rows.map(envelope), {
        deadline: Date.now() + this.publishBudgetMs,
      });
    } catch {
      // Nothing is confirmed: the whole batch is sent again next run.
      this.alert({
        source: 'outbox',
        code: 'outbox-publish-failed',
        subject: this.options.relayName,
        message: `publishing ${rows.length} event(s) failed; they are retried`,
      });
      return 0;
    }
    confirmed = Math.max(0, Math.min(rows.length, Math.trunc(confirmed)));
    if (confirmed < rows.length) {
      this.alert({
        source: 'outbox',
        code: 'outbox-publish-partial',
        subject: this.options.relayName,
        message: `${rows.length - confirmed} of ${rows.length} event(s) were not confirmed; they are retried`,
      });
    }
    return confirmed;
  }

  private async relay(client: pg.PoolClient): Promise<RelayRunResult> {
    const { rows: lock } = await client.query<{ locked: boolean }>(
      'SELECT pg_catalog.pg_try_advisory_xact_lock($1::int, $2::int) AS locked',
      [OUTBOX_RELAY_LOCK.namespace, OUTBOX_RELAY_LOCK.key],
    );
    if (lock[0]?.locked !== true) return { status: 'busy' };

    const cursor = await this.readCursor(client);

    const rows = await this.pendingRows(client, cursor);
    if (rows.length === 0) {
      return { status: 'done', published: 0, unconfirmed: 0, cursor };
    }

    this.alertLag(rows);

    const confirmed = await this.publishBatch(rows);
    if (confirmed === 0) {
      return { status: 'done', published: 0, unconfirmed: rows.length, cursor };
    }

    const last = rows[confirmed - 1]!;
    await client.query(
      `INSERT INTO core.outbox_relay_state (relay_name, last_xid, last_id)
       VALUES ($1, $2::xid8, $3::uuid)
       ON CONFLICT (relay_name) DO UPDATE
         SET last_xid = EXCLUDED.last_xid, last_id = EXCLUDED.last_id,
             updated_at = pg_catalog.now()`,
      [this.options.relayName, last.writer_xid, last.id],
    );
    return {
      status: 'done',
      published: confirmed,
      unconfirmed: rows.length - confirmed,
      cursor: { lastXid: last.writer_xid, lastId: last.id },
    };
  }
}
