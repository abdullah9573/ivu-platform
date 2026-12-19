import type pg from 'pg';
import { loggingAlertSink, type AlertSink } from '../alerts/alerts.js';

// The long-transaction alert (threat model PG-11; database design D12 "risk
// window", D13). A transaction that holds an xid open holds back the xid8
// horizon, so the audit sealer and the outbox relays stop moving. The alert
// fires when the same transaction has been the oldest open one for longer
// than the threshold (default 5 minutes).
//
// It needs NO built-in monitoring role (decision log 2026-12-19): instead of
// reading other roles' sessions from pg_stat_activity (which needs
// pg_read_all_stats, part of pg_monitor), it reads the horizon itself from
// pg_current_snapshot(), which every login may call. When the snapshot's
// xmin is below its xmax, xmin is the oldest transaction still running; if
// the same xmin is seen again after the threshold, that transaction has been
// open at least that long. This is exactly the effect PG-11 is about. The
// session's role and query are not needed for the alert; operators look them
// up with database administrator access.
//
// It keeps its observation in memory: after a restart, or when scheduled
// runs land on different worker instances, the alert can come up to one
// threshold later, never falsely.

export interface HorizonMonitorOptions {
  /** Default 5 minutes (PG-11). */
  readonly thresholdMs?: number;
  /** While the same transaction stays open, alert again after this. Default 15 minutes. */
  readonly repeatMs?: number;
  readonly alert?: AlertSink;
  /** Injected clock. */
  readonly now?: () => Date;
}

/** What one check saw. */
export interface HorizonObservation {
  /** The oldest running transaction id, or null when none holds the horizon. */
  readonly oldestXid: string | null;
  /** How long it has been the oldest, as far as this monitor knows. */
  readonly heldMs: number;
  readonly alerted: boolean;
}

/** Watches the xid8 horizon and alerts on a transaction that holds it too long. */
export class HorizonMonitor {
  private readonly thresholdMs: number;
  private readonly repeatMs: number;
  private readonly alert: AlertSink;
  private readonly now: () => Date;
  private oldest: { xid: string; since: number; alertedAt: number | null } | null = null;

  constructor(
    private readonly pool: Pick<pg.Pool, 'query'>,
    options: HorizonMonitorOptions = {},
  ) {
    this.thresholdMs = Math.max(1, Math.trunc(options.thresholdMs ?? 300_000));
    this.repeatMs = Math.max(1, Math.trunc(options.repeatMs ?? 900_000));
    this.alert = options.alert ?? loggingAlertSink();
    this.now = options.now ?? (() => new Date());
  }

  async check(): Promise<HorizonObservation> {
    const { rows } = await this.pool.query<{ xmin: string }>(
      'SELECT pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text AS xmin',
    );
    const now = this.now().getTime();
    const xmin = rows[0]!.xmin;
    if (!(await this.running(xmin))) {
      this.oldest = null;
      return { oldestXid: null, heldMs: 0, alerted: false };
    }
    if (this.oldest?.xid !== xmin) {
      this.oldest = { xid: xmin, since: now, alertedAt: null };
    }
    const held = now - this.oldest.since;
    const due =
      held >= this.thresholdMs &&
      (this.oldest.alertedAt === null || now - this.oldest.alertedAt >= this.repeatMs);
    if (due) {
      this.oldest.alertedAt = now;
      this.alert({
        source: 'database',
        code: 'long-transaction',
        subject: `xid ${xmin}`,
        message: `a transaction has held the xid8 horizon for at least ${Math.floor(held / 1000)} s; the audit sealer and outbox relays wait for it`,
      });
    }
    return { oldestXid: xmin, heldMs: held, alerted: due };
  }

  /** Whether the transaction id is running; an id not yet assigned is not. */
  private async running(xid: string): Promise<boolean> {
    try {
      const { rows } = await this.pool.query<{ status: string | null }>(
        'SELECT pg_catalog.pg_xact_status($1::xid8) AS status',
        [xid],
      );
      return rows[0]?.status === 'in progress';
    } catch (error) {
      // 22023: "transaction ID is in the future", i.e. nothing runs.
      if ((error as { code?: unknown }).code === '22023') return false;
      throw error;
    }
  }
}
