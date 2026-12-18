import type pg from 'pg';
import {
  eventHash,
  eventRecordFromRow,
  eventSelectList,
  FORMAT_VERSION,
  GENESIS_SEAL_HASH,
  leafHash,
  merkleRoot,
  sealHash,
} from '../chain/encoding.js';
import {
  anchorHeadMessage,
  type AnchoredHead,
  type AuditAnchor,
} from '../anchoring/audit-anchor.js';
import type { AuditSignatureVerifier } from '../signing/audit-signer.js';
import { defaultAuditAlert, type AuditAlert } from './sealer.js';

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

interface SealRow {
  seal_no: string;
  cluster_code: string;
  format_version: string;
  first_seq: string;
  last_seq: string;
  event_count: string;
  xid_from: string;
  xid_to: string;
  merkle_root: Buffer;
  prev_seal_hash: Buffer;
  seal_hash: Buffer;
  signature: Buffer;
  kms_key_id: string;
  signature_algorithm: string;
  period_start_us: string;
  period_end_us: string;
  sealed_at_us: string;
}

const MICROS = (column: string): string =>
  `(extract(epoch FROM ${column}) * 1000000)::bigint::text AS ${column}_us`;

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

  private async checkStream(
    client: pg.PoolClient,
    tenantId: string,
    findings: VerificationFinding[],
  ): Promise<number> {
    const add = (finding: Omit<VerificationFinding, 'tenantId'>): void => {
      findings.push({ tenantId, ...finding });
    };
    const { rows: seals } = await client.query<SealRow>(
      `SELECT seal_no::text, cluster_code, format_version::text, first_seq::text,
              last_seq::text, event_count::text, xid_from::text, xid_to::text, merkle_root,
              prev_seal_hash, seal_hash, signature, kms_key_id, signature_algorithm,
              ${MICROS('period_start')}, ${MICROS('period_end')}, ${MICROS('sealed_at')}
         FROM audit.seals WHERE tenant_id = $1::uuid ORDER BY seal_no`,
      [tenantId],
    );

    let expectedSealNo = 1n;
    let prevHash = GENESIS_SEAL_HASH;
    let prevLastSeq = 0n;
    let prevXidTo = 0n;
    let eventsChecked = 0;
    for (const seal of seals) {
      const sealNo = BigInt(seal.seal_no);
      const firstSeq = BigInt(seal.first_seq);
      const lastSeq = BigInt(seal.last_seq);
      const xidFrom = BigInt(seal.xid_from);
      const xidTo = BigInt(seal.xid_to);
      const at = { sealNo: seal.seal_no };
      if (sealNo !== expectedSealNo) add({ code: 'seal-missing', ...at });
      if (!seal.prev_seal_hash.equals(prevHash)) add({ code: 'seal-chain-broken', ...at });
      if (firstSeq !== prevLastSeq + 1n) add({ code: 'seal-sequence-gap', ...at });
      if (xidFrom !== prevXidTo) add({ code: 'seal-xid-gap', ...at });
      if (seal.cluster_code !== this.options.clusterCode)
        add({ code: 'seal-wrong-cluster', ...at });
      if (Number(seal.format_version) !== FORMAT_VERSION) {
        add({ code: 'seal-unknown-format', ...at });
      }

      // Chain entries and events of this seal, in sequence order.
      const { rows: entries } = await client.query<Record<string, unknown>>(
        `SELECT c.seq::text AS entry_seq, c.event_id::text AS entry_event_id,
                c.event_hash AS entry_hash, c.seal_no::text AS entry_seal_no,
                (e.id IS NOT NULL) AS event_exists, ${eventSelectList('e')}
           FROM audit.chain_entries c
           LEFT JOIN audit.events e ON e.tenant_id = c.tenant_id AND e.id = c.event_id
          WHERE c.tenant_id = $1::uuid AND c.seq BETWEEN $2::bigint AND $3::bigint
          ORDER BY c.seq, c.event_id`,
        [tenantId, seal.first_seq, seal.last_seq],
      );
      const leaves: Buffer[] = [];
      let expectedSeq = firstSeq;
      let previousOrder: [bigint, string] | null = null;
      for (const entry of entries) {
        const seq = BigInt(entry.entry_seq as string);
        const where = { sealNo: seal.seal_no, seq: entry.entry_seq as string };
        if (seq !== expectedSeq) add({ code: 'chain-entry-missing', ...where });
        expectedSeq = seq + 1n;
        if (entry.entry_seal_no !== seal.seal_no) add({ code: 'chain-entry-wrong-seal', ...where });
        const storedHash = entry.entry_hash as Buffer;
        leaves.push(leafHash(tenantId, seq, storedHash));
        const eventId = entry.entry_event_id as string;
        if (entry.event_exists !== true) {
          add({ code: 'event-missing', ...where, eventId });
          continue;
        }
        eventsChecked += 1;
        const event = eventRecordFromRow(entry);
        if (!eventHash(event).equals(storedHash))
          add({ code: 'event-modified', ...where, eventId });
        const xid = event.writer_xid!;
        if (xid < xidFrom || xid >= xidTo) {
          add({ code: 'event-outside-seal-range', ...where, eventId });
        }
        if (
          previousOrder !== null &&
          (xid < previousOrder[0] || (xid === previousOrder[0] && eventId <= previousOrder[1]))
        ) {
          add({ code: 'event-order-mismatch', ...where, eventId });
        }
        previousOrder = [xid, eventId];
      }
      if (entries.length !== Number(seal.event_count) || expectedSeq !== lastSeq + 1n) {
        add({ code: 'chain-entry-missing', ...at });
      }
      if (!merkleRoot(leaves).equals(seal.merkle_root))
        add({ code: 'merkle-root-mismatch', ...at });

      const content = {
        clusterCode: seal.cluster_code,
        tenantId,
        sealNo,
        firstSeq,
        lastSeq,
        eventCount: BigInt(seal.event_count),
        xidFrom,
        xidTo,
        merkleRoot: seal.merkle_root,
        prevSealHash: seal.prev_seal_hash,
        periodStart: BigInt(seal.period_start_us),
        periodEnd: BigInt(seal.period_end_us),
        sealedAt: BigInt(seal.sealed_at_us),
        keyId: seal.kms_key_id,
        algorithm: seal.signature_algorithm,
      };
      const recomputed = sealHash(content);
      if (!recomputed.equals(seal.seal_hash)) add({ code: 'seal-hash-mismatch', ...at });
      if (!(await this.options.signatures.verify(seal.kms_key_id, recomputed, seal.signature))) {
        add({ code: 'seal-signature-invalid', ...at });
      }

      expectedSealNo = sealNo + 1n;
      prevHash = seal.seal_hash;
      prevLastSeq = lastSeq;
      prevXidTo = xidTo;
    }

    // Chain entries beyond the last seal, or a whole seal deleted at the end.
    const { rows: beyond } = await client.query<{ seq: string }>(
      `SELECT seq::text FROM audit.chain_entries
        WHERE tenant_id = $1::uuid AND seq > $2::bigint ORDER BY seq LIMIT 100`,
      [tenantId, prevLastSeq.toString()],
    );
    for (const row of beyond) add({ code: 'chain-entry-unsealed', seq: row.seq });

    // Events inside the sealed xid range that no chain entry covers: an
    // event inserted into a sealed range, or one whose entry was deleted.
    const { rows: orphans } = await client.query<{ id: string }>(
      `SELECT e.id::text FROM audit.events e
        WHERE e.tenant_id = $1::uuid AND e.writer_xid < $2::xid8
          AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                           WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id)
        ORDER BY e.id LIMIT 100`,
      [tenantId, prevXidTo.toString()],
    );
    for (const row of orphans) add({ code: 'event-not-in-chain', eventId: row.id });

    // The head the sealer will build on must match the last seal.
    const { rows: state } = await client.query<{
      last_seq: string;
      last_seal_no: string;
      last_xid: string;
      last_seal_hash: Buffer;
    }>(
      `SELECT last_seq::text, last_seal_no::text, last_xid::text, last_seal_hash
         FROM audit.sealer_state WHERE tenant_id = $1::uuid`,
      [tenantId],
    );
    const head = state[0];
    // A stream with events but no seal yet has no head; the unsealed check
    // covers it, and the anchor covers a deleted head.
    if (head === undefined && seals.length === 0) return eventsChecked;
    if (
      head === undefined ||
      BigInt(head.last_seal_no) !== expectedSealNo - 1n ||
      BigInt(head.last_seq) !== prevLastSeq ||
      BigInt(head.last_xid) !== prevXidTo ||
      !head.last_seal_hash.equals(prevHash)
    ) {
      add({ code: 'state-mismatch' });
    }
    return eventsChecked;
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
