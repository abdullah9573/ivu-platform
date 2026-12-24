import { Logger } from '@nestjs/common';
import type pg from 'pg';
import { ADVISORY_LOCK_KEYS, ADVISORY_LOCK_NAMESPACE } from '../../db/advisory-locks.js';
import {
  AnchorRegressionError,
  anchorHeadMessage,
  type AnchoredHead,
  type AuditAnchor,
} from '../anchoring/audit-anchor.js';
import {
  GENESIS_SEAL_HASH,
  leafHash,
  merkleRoot,
  sealHash,
  type AuditEventRecord,
  type SealContent,
} from '../chain/encoding.js';
import type { AuditSigner } from '../signing/audit-signer.js';
import {
  groupByStream,
  selectBatch,
  streamsBehindAnchor,
  streamsToSeal,
  type PreparedSeal,
  type StreamState,
} from './seal-batch.js';
import { sealClock, writeSeal } from './seal-writes.js';

// Stage 2 of the audit seal (database design D12): the sealer job. One active
// instance per application database (one per cluster in our layout; the
// advisory lock is per database), run every 30-60 s by the worker (task 10).
// Each run, in one transaction as app_audit_sealer:
//
// 1. takes the sealer lock, or returns `busy` at once (an alert after
//    `busyAlertAfter` busy runs in a row: a stuck holder stops sealing);
// 2. reads the horizon h = pg_snapshot_xmin(pg_current_snapshot()): every
//    transaction below h has ended, so the committed events with
//    writer_xid < h are complete and can never change. A horizon below the
//    last sealed one (possible only after a restore or a logical migration)
//    halts the run with an alert; see the runbook in apps/api/AGENTS.md;
// 3. reads the new events, writer_xid in [L, h), where L is the highest
//    horizon already sealed, at most `maxEventsPerRun` per run: when there
//    are more, h is lowered to the first xid left out (a single transaction
//    is never split), and the next run continues from there;
// 4. per stream (one tenant), orders them by (writer_xid, id), gives each the
//    next gap-free sequence number and hashes the canonical encoding. A row
//    that cannot be encoded is quarantined with an alert, so one bad row
//    never stops sealing for the other streams; the verifier then reports it;
// 5. computes and signs one seal per stream with events (and an empty seal
//    for a stream whose last seal is older than `emptySealAfterMs`), all
//    before the first write, so the transaction holds no xid while signing;
// 6. writes chain entries, seals and stream heads, commits, then publishes
//    the signed heads to the anchor outside the database.
//
// Before sealing, every stream to be sealed is compared with its latest
// anchored head: when the database is behind the anchor (a lower seal
// number, or the same number with another hash), the run halts with the
// alert `stream-behind-anchor`, so a rewritten tail is never sealed again
// over a different history. A publish the anchor refuses as a regression
// halts this sealer instance until it is restarted after investigation.
//
// A rolled-back transaction never reaches step 3, so it leaves no gap. The
// lock is transaction-scoped, so it works through a transaction-mode pooler
// (D21). Plain details are re-validated and encrypted details must hold the
// key-store envelope; a violation is an alert and the event is still sealed.

/**
 * The sealer lock: the two-key form with the IVU namespace and the reserved
 * key (platform/db/advisory-locks.ts); advisory locks are per database.
 */
export const SEALER_LOCK = {
  namespace: ADVISORY_LOCK_NAMESPACE,
  key: ADVISORY_LOCK_KEYS.auditSealer,
} as const;

export interface AuditSealerOptions {
  /** This database cluster, written on every seal (`cluster_code`). */
  readonly clusterCode: string;
  readonly signer: AuditSigner;
  /** Where signed stream heads are published after each run. */
  readonly anchor: AuditAnchor;
  /** A stream with no seal for this long gets an empty seal. Default 1 hour. */
  readonly emptySealAfterMs?: number;
  /** Most events sealed in one run (one transaction is never split). Default 10,000. */
  readonly maxEventsPerRun?: number;
  /** Alert after this many `busy` results in a row. Default 5. */
  readonly busyAlertAfter?: number;
  /** Receives alerts. Defaults to the Nest logger (context `Audit`). */
  readonly alert?: (alert: AuditAlert) => void;
}

/** An alert: a fixed code and IDs only, never event content. */
export interface AuditAlert {
  readonly code: string;
  readonly tenantId?: string;
  readonly eventId?: string;
  readonly message: string;
}

export type SealRunResult =
  | { readonly status: 'busy' }
  | { readonly status: 'halted'; readonly alerts: readonly AuditAlert[] }
  | {
      readonly status: 'done';
      readonly horizon: bigint;
      readonly eventsSealed: number;
      readonly seals: number;
      readonly emptySeals: number;
      readonly quarantined: number;
      readonly alerts: readonly AuditAlert[];
    };

const CLUSTER_CODE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function defaultAuditAlert(): (alert: AuditAlert) => void {
  const logger = new Logger('Audit');
  return (alert) => {
    logger.error(
      `audit alert ${alert.code}${alert.tenantId === undefined ? '' : ` stream ${alert.tenantId}`}` +
        `${alert.eventId === undefined ? '' : ` event ${alert.eventId}`}: ${alert.message}`,
    );
  };
}

export class AuditSealer {
  private readonly emptySealAfterMicros: bigint;
  private readonly maxEventsPerRun: number;
  private readonly busyAlertAfter: number;
  private readonly alert: (alert: AuditAlert) => void;
  private consecutiveBusy = 0;
  private anchorRegression: AuditAlert | null = null;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: AuditSealerOptions,
  ) {
    if (!CLUSTER_CODE.test(options.clusterCode)) {
      throw new Error('clusterCode must be a short lower-case code');
    }
    this.emptySealAfterMicros = BigInt(Math.trunc(options.emptySealAfterMs ?? 3_600_000)) * 1000n;
    this.maxEventsPerRun = Math.max(1, Math.trunc(options.maxEventsPerRun ?? 10_000));
    this.busyAlertAfter = Math.max(1, Math.trunc(options.busyAlertAfter ?? 5));
    this.alert = options.alert ?? defaultAuditAlert();
  }

  /** Runs one sealing pass. Safe to call often; a second instance returns `busy`. */
  async sealOnce(): Promise<SealRunResult> {
    if (this.anchorRegression !== null) {
      return { status: 'halted', alerts: [this.anchorRegression] };
    }
    const client = await this.pool.connect();
    let result: SealRunResult;
    let heads: AnchoredHead[];
    try {
      await client.query('BEGIN');
      try {
        const run = await this.seal(client);
        result = run.result;
        heads = run.heads;
        await client.query(result.status === 'done' ? 'COMMIT' : 'ROLLBACK');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } finally {
      client.release();
    }

    if (result.status === 'busy') {
      this.consecutiveBusy += 1;
      if (this.consecutiveBusy === this.busyAlertAfter) {
        this.alert({
          code: 'sealer-busy',
          message: `the sealer lock was held for ${this.consecutiveBusy} runs in a row`,
        });
      }
      return result;
    }
    this.consecutiveBusy = 0;
    for (const alert of result.alerts) this.alert(alert);
    if (heads.length > 0) {
      try {
        await this.options.anchor.publish(this.options.clusterCode, heads);
      } catch (error) {
        if (error instanceof AnchorRegressionError) {
          this.anchorRegression = {
            code: 'anchor-head-regression',
            tenantId: error.tenantId,
            message: 'the anchor refused a head that does not move forward; sealing is halted',
          };
          this.alert(this.anchorRegression);
          return { status: 'halted', alerts: [this.anchorRegression] };
        }
        // The heads are published again with the stream's next seal (at
        // least hourly); the verifier compares with the last anchored head.
        this.alert({ code: 'anchor-publish-failed', message: 'stream heads were not anchored' });
      }
    }
    return result;
  }

  private async seal(
    client: pg.PoolClient,
  ): Promise<{ result: SealRunResult; heads: AnchoredHead[] }> {
    const { rows: lock } = await client.query<{ locked: boolean }>(
      'SELECT pg_catalog.pg_try_advisory_xact_lock($1::int, $2::int) AS locked',
      [SEALER_LOCK.namespace, SEALER_LOCK.key],
    );
    if (lock[0]?.locked !== true) return { result: { status: 'busy' }, heads: [] };
    // After the lock, so no other sealer can publish a head between this
    // read and this run's checks. The transaction has no xid yet (nothing
    // written), so the external call holds back no horizon.
    const anchored = await this.options.anchor.latestHeads(this.options.clusterCode);

    // After the lock, so a sealer that committed just before is visible.
    const clock = await sealClock(client);
    let horizon = clock.horizon;
    const sealedAt = clock.sealedAt;

    const states = await this.loadStates(client);
    const lower = [...states.values()].reduce(
      (max, state) => (state.lastXid > max ? state.lastXid : max),
      0n,
    );
    if (horizon < lower) {
      const alert: AuditAlert = {
        code: 'horizon-moved-backwards',
        message:
          'the transaction horizon is below the last sealed horizon; re-baseline the streams',
      };
      return { result: { status: 'halted', alerts: [alert] }, heads: [] };
    }

    const batch = await selectBatch(client, lower, horizon, this.maxEventsPerRun);
    const selected = batch.selected;
    horizon = batch.horizon;

    const { alerts, byStream, quarantined } = await groupByStream(client, selected);

    // Streams with new events, plus streams whose last seal is too old.
    const streams = streamsToSeal(byStream, states, sealedAt, this.emptySealAfterMicros);

    // A stream must not be sealed when the database is behind its anchor.
    const behind = streamsBehindAnchor(streams, anchored, states);
    if (behind.length > 0) return { result: { status: 'halted', alerts: behind }, heads: [] };

    // Compute and sign everything first: no write, so no xid, while signing.
    const prepared: PreparedSeal[] = [];
    for (const tenantId of streams) {
      prepared.push(
        await this.prepareSeal(
          tenantId,
          byStream.get(tenantId) ?? [],
          states.get(tenantId),
          horizon,
          sealedAt,
        ),
      );
    }

    for (const seal of prepared) await writeSeal(client, seal, horizon);
    const heads = prepared.map((seal) => seal.head);

    return {
      result: {
        status: 'done',
        horizon,
        eventsSealed: selected.length - quarantined,
        seals: prepared.length,
        emptySeals: prepared.filter((seal) => seal.events.length === 0).length,
        quarantined,
        alerts,
      },
      heads,
    };
  }

  private async loadStates(client: pg.PoolClient): Promise<Map<string, StreamState>> {
    const { rows } = await client.query<{
      tenant_id: string;
      last_xid: string;
      last_seq: string;
      last_seal_no: string;
      last_seal_hash: Buffer;
      last_period_end_us: string;
    }>(
      `SELECT tenant_id::text, last_xid::text, last_seq::text, last_seal_no::text, last_seal_hash,
              (extract(epoch FROM last_period_end) * 1000000)::bigint::text AS last_period_end_us
         FROM audit.sealer_state`,
    );
    return new Map(
      rows.map((row) => [
        row.tenant_id,
        {
          lastXid: BigInt(row.last_xid),
          lastSeq: BigInt(row.last_seq),
          lastSealNo: BigInt(row.last_seal_no),
          lastSealHash: row.last_seal_hash,
          lastPeriodEnd: BigInt(row.last_period_end_us),
        },
      ]),
    );
  }

  private async prepareSeal(
    tenantId: string,
    events: readonly { record: AuditEventRecord; hash: Buffer }[],
    state: StreamState | undefined,
    horizon: bigint,
    sealedAt: bigint,
  ): Promise<PreparedSeal> {
    const sealNo = (state?.lastSealNo ?? 0n) + 1n;
    const firstSeq = (state?.lastSeq ?? 0n) + 1n;
    const leaves = events.map((event, index) =>
      leafHash(tenantId, firstSeq + BigInt(index), event.hash),
    );
    // A stream's first period starts at its earliest recorded event.
    const earliest = events.reduce<bigint | null>((min, event) => {
      const at = event.record.recorded_at!;
      return min === null || at < min ? at : min;
    }, null);
    const content: SealContent = {
      clusterCode: this.options.clusterCode,
      tenantId,
      sealNo,
      firstSeq,
      lastSeq: firstSeq + BigInt(events.length) - 1n,
      eventCount: BigInt(events.length),
      xidFrom: state?.lastXid ?? 0n,
      xidTo: horizon,
      merkleRoot: merkleRoot(leaves),
      prevSealHash: state?.lastSealHash ?? GENESIS_SEAL_HASH,
      periodStart: state?.lastPeriodEnd ?? earliest ?? sealedAt,
      periodEnd: sealedAt,
      sealedAt,
      keyId: this.options.signer.keyId,
      algorithm: this.options.signer.algorithm,
    };
    const hash = sealHash(content);
    const signature = Buffer.from(await this.options.signer.sign(hash));
    const head: AnchoredHead = {
      tenantId,
      sealNo,
      sealHash: hash,
      keyId: this.options.signer.keyId,
      signature: Buffer.from(
        await this.options.signer.sign(
          anchorHeadMessage(this.options.clusterCode, tenantId, sealNo, hash),
        ),
      ),
    };
    return {
      content,
      hash,
      signature,
      head,
      events: events.map((event) => ({ id: event.record.id!, hash: event.hash })),
    };
  }
}
