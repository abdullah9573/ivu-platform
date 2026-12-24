import type pg from 'pg';
import {
  anchorHeadMessage,
  type AnchoredHead,
  type AuditAnchor,
} from '../anchoring/audit-anchor.js';
import type { AuditSignatureVerifier } from '../signing/audit-signer.js';
import { defaultAuditAlert, type AuditAlert } from './sealer.js';
import { checkStream } from './verify-stream.js';

// The audit verifier (database design D12, SEC-07; threat model AUD-1,
// AUD-3, AUD-4). Run daily and on demand by the worker (task 10) as
// app_audit_sealer. Per stream it recomputes every event hash, every Merkle
// root, every seal hash and signature, and checks the seal links, the
// sequence and xid continuity, the head in sealer_state and the signed head
// anchored outside the database. So it detects a modified, deleted, inserted
// or reordered event, chain entry or seal, a cut-off tail and a deleted
// stream. A separate check reports events still unsealed after 10 minutes.
// Every result is written to audit.verifications as finding codes and counts
// only (other tenants' IDs never reach that table); failures are alerts with
// IDs, never event content.

export type VerificationFindingCode =
  | 'seal-missing'
  | 'seal-chain-broken'
  | 'seal-hash-mismatch'
  | 'seal-signature-invalid'
  | 'seal-sequence-gap'
  | 'seal-xid-gap'
  | 'seal-unknown-format'
  | 'seal-wrong-cluster'
  | 'chain-entry-missing'
  | 'chain-entry-wrong-seal'
  | 'chain-entry-unsealed'
  | 'event-missing'
  | 'event-modified'
  | 'event-outside-seal-range'
  | 'event-order-mismatch'
  | 'event-not-in-chain'
  | 'merkle-root-mismatch'
  | 'state-mismatch'
  | 'anchor-head-missing'
  | 'anchor-head-mismatch'
  | 'anchor-signature-invalid'
  | 'event-unsealed';

export interface VerificationFinding {
  readonly code: VerificationFindingCode;
  readonly tenantId: string;
  readonly sealNo?: string;
  readonly seq?: string;
  readonly eventId?: string;
}

export interface VerificationResult {
  readonly result: 'pass' | 'fail';
  readonly streamsChecked: number;
  readonly eventsChecked: number;
  readonly findings: readonly VerificationFinding[];
}

export interface AuditVerifierOptions {
  readonly clusterCode: string;
  readonly signatures: AuditSignatureVerifier;
  /** The anchor the sealer publishes signed stream heads to. */
  readonly anchor: AuditAnchor;
  /** Events older than this without a chain entry are an alert. Default 10 minutes. */
  readonly unsealedAfterMs?: number;
  /** How far back the unsealed check looks. Default 7 days (the daily full check covers all). */
  readonly unsealedLookbackMs?: number;
  readonly alert?: (alert: AuditAlert) => void;
}

export class AuditVerifier {
  private readonly alert: (alert: AuditAlert) => void;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: AuditVerifierOptions,
  ) {
    this.alert = options.alert ?? defaultAuditAlert();
  }

  /** Verifies every stream of this cluster and records the result. */
  async verifyAll(): Promise<VerificationResult> {
    const startedAt = new Date();
    // The anchored heads are read once, before the first database read: a
    // head published while the verifier runs is then never ahead of the
    // database snapshot it is compared with.
    const anchored = await this.options.anchor.latestHeads(this.options.clusterCode);
    // Every stream the database or the anchor knows, so a stream whose seals
    // and head were deleted is still checked.
    const { rows } = await this.pool.query<{ tenant_id: string }>(
      `SELECT tenant_id::text FROM audit.sealer_state
        UNION SELECT DISTINCT tenant_id::text FROM audit.seals
        UNION SELECT DISTINCT tenant_id::text FROM audit.events`,
    );
    const streams = [...new Set([...rows.map((row) => row.tenant_id), ...anchored.keys()])].sort();
    const findings: VerificationFinding[] = [];
    let eventsChecked = 0;
    for (const tenantId of streams) {
      const stream = await this.verifyStream(tenantId, { record: false, anchored });
      findings.push(...stream.findings);
      eventsChecked += stream.eventsChecked;
    }
    // Across streams: an event must have a chain entry once it is below the
    // highest sealed horizon or older than the unsealed limit, whatever its
    // stream's own state says (the age rule still holds if heads were deleted).
    const { rows: orphans } = await this.pool.query<{ tenant_id: string; id: string }>(
      `SELECT e.tenant_id::text, e.id::text FROM audit.events e
        WHERE (e.writer_xid < coalesce((SELECT max(s.last_xid) FROM audit.sealer_state s), '0'::xid8)
               OR e.recorded_at < pg_catalog.now() - $1::bigint * interval '1 millisecond')
          AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                           WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id)
        ORDER BY e.tenant_id, e.id LIMIT 1000`,
      [Math.trunc(this.options.unsealedAfterMs ?? 600_000)],
    );
    const known = new Set(
      findings
        .filter((finding) => finding.code === 'event-not-in-chain')
        .map((finding) => finding.eventId),
    );
    for (const row of orphans) {
      if (!known.has(row.id)) {
        findings.push({ code: 'event-not-in-chain', tenantId: row.tenant_id, eventId: row.id });
      }
    }
    const result: VerificationResult = {
      result: findings.length === 0 ? 'pass' : 'fail',
      streamsChecked: streams.length,
      eventsChecked,
      findings,
    };
    await this.record('full', startedAt, result);
    return result;
  }

  /** Verifies one stream (one tenant in this cluster). */
  async verifyStream(
    tenantId: string,
    options: { record?: boolean; anchored?: ReadonlyMap<string, AnchoredHead> } = {},
  ): Promise<VerificationResult> {
    const startedAt = new Date();
    // Read before the snapshot (see verifyAll).
    const anchored =
      options.anchored ?? (await this.options.anchor.latestHeads(this.options.clusterCode));
    const client = await this.pool.connect();
    const findings: VerificationFinding[] = [];
    let eventsChecked: number;
    try {
      // One snapshot for the whole stream, so a concurrent sealer run never
      // looks like a break.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      eventsChecked = await this.checkStream(client, tenantId, findings);
      await this.checkAnchor(client, tenantId, findings, anchored.get(tenantId));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const result: VerificationResult = {
      result: findings.length === 0 ? 'pass' : 'fail',
      streamsChecked: 1,
      eventsChecked,
      findings,
    };
    if (options.record !== false) await this.record('full', startedAt, result);
    return result;
  }

  /**
   * D12 risk window: alerts on any event recorded more than
   * `unsealedAfterMs` ago that has no chain entry. It looks back
   * `unsealedLookbackMs` (with an id bound, so only recent partitions are
   * read); it does not trust the xid cursor, so it still works if the
   * horizon ever moves backwards.
   */
  async checkUnsealed(): Promise<VerificationResult> {
    const startedAt = new Date();
    const lookback = Math.trunc(this.options.unsealedLookbackMs ?? 7 * 86_400_000);
    const lowerId = uuidv7Floor(Date.now() - lookback);
    const { rows } = await this.pool.query<{ tenant_id: string; id: string }>(
      `SELECT e.tenant_id::text, e.id::text
         FROM audit.events e
        WHERE e.id >= $2::uuid
          AND e.recorded_at < pg_catalog.now() - $1::bigint * interval '1 millisecond'
          AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                           WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id)
        ORDER BY e.tenant_id, e.id
        LIMIT 1000`,
      [Math.trunc(this.options.unsealedAfterMs ?? 600_000), lowerId],
    );
    const findings: VerificationFinding[] = rows.map((row) => ({
      code: 'event-unsealed',
      tenantId: row.tenant_id,
      eventId: row.id,
    }));
    const result: VerificationResult = {
      result: findings.length === 0 ? 'pass' : 'fail',
      streamsChecked: new Set(rows.map((row) => row.tenant_id)).size,
      eventsChecked: rows.length,
      findings,
    };
    await this.record('unsealed', startedAt, result);
    return result;
  }

  /** The newest anchored head of the stream must exist in the database, unchanged. */
  private async checkAnchor(
    client: pg.PoolClient,
    tenantId: string,
    findings: VerificationFinding[],
    head: AnchoredHead | undefined,
  ): Promise<void> {
    if (head === undefined) return;
    const at = { tenantId, sealNo: head.sealNo.toString() };
    const message = anchorHeadMessage(
      this.options.clusterCode,
      tenantId,
      head.sealNo,
      head.sealHash,
    );
    if (!(await this.options.signatures.verify(head.keyId, message, head.signature))) {
      findings.push({ code: 'anchor-signature-invalid', ...at });
    }
    const { rows } = await client.query<{ seal_hash: Buffer }>(
      'SELECT seal_hash FROM audit.seals WHERE tenant_id = $1::uuid AND seal_no = $2::bigint',
      [tenantId, head.sealNo.toString()],
    );
    if (rows[0] === undefined) {
      findings.push({ code: 'anchor-head-missing', ...at });
    } else if (!rows[0].seal_hash.equals(head.sealHash)) {
      findings.push({ code: 'anchor-head-mismatch', ...at });
    }
  }

  private checkStream(
    client: pg.PoolClient,
    tenantId: string,
    findings: VerificationFinding[],
  ): Promise<number> {
    return checkStream(client, tenantId, findings, this.options);
  }

  private async record(
    scope: 'full' | 'unsealed',
    startedAt: Date,
    result: VerificationResult,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit.verifications (cluster_code, scope, started_at, finished_at, result,
                                        streams_checked, events_checked, failure_count,
                                        first_failure, details)
       VALUES ($1, $2, $3, pg_catalog.clock_timestamp(), $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        this.options.clusterCode,
        scope,
        startedAt,
        result.result,
        result.streamsChecked,
        result.eventsChecked,
        result.findings.length,
        result.findings[0]?.code ?? null,
        JSON.stringify(countByCode(result.findings)),
      ],
    );
    for (const finding of result.findings.slice(0, 100)) {
      this.alert({
        code: finding.code,
        tenantId: finding.tenantId,
        ...(finding.eventId === undefined ? {} : { eventId: finding.eventId }),
        message: `audit verification failed: ${finding.code}`,
      });
    }
  }
}

/** Codes and counts only: the stored result never names another tenant's events. */
function countByCode(findings: readonly VerificationFinding[]): { code: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const finding of findings) counts.set(finding.code, (counts.get(finding.code) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => ({ code, count }));
}

/** The smallest UUIDv7 at time `ms`: a lower id bound for partition pruning. */
function uuidv7Floor(ms: number): string {
  const time = Math.max(0, Math.trunc(ms)).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7000-8000-000000000000`;
}
