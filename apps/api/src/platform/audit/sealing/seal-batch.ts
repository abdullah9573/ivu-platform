import type pg from 'pg';
import type { AnchoredHead } from '../anchoring/audit-anchor.js';
import {
  eventHash,
  eventRecordFromRow,
  eventSelectList,
  type AuditEventRecord,
  type SealContent,
} from '../chain/encoding.js';
import { isEnvelope } from '../encryption/envelope.js';
import { loadDetailSchemas, plainDetailsViolation } from './detail-check.js';
import type { AuditAlert } from './sealer.js';

// One sealing run's batch (Milestone 0; D12, threat model AUD-1, AUD-3),
// split from sealer.ts: the events below the horizon, capped per run
// without splitting a transaction; their hashes per tenant stream, with
// unencodable events quarantined; and the streams the database holds
// behind their anchored heads.

/** What the sealer knows of one stream's last seal. */
export interface StreamState {
  lastXid: bigint;
  lastSeq: bigint;
  lastSealNo: bigint;
  lastSealHash: Buffer;
  lastPeriodEnd: bigint;
}

/** One stream's seal, computed and signed before anything is written. */
export interface PreparedSeal {
  readonly content: SealContent;
  readonly hash: Buffer;
  readonly signature: Buffer;
  readonly head: AnchoredHead;
  readonly events: readonly { readonly id: string; readonly hash: Buffer }[];
}

/** The fields an event must have to be sealed. */
const REQUIRED_FIELDS = ['tenant_id', 'id', 'writer_xid', 'occurred_at', 'recorded_at'] as const;

/**
 * The events from `lower` up to the horizon, at most `maxEvents` of them;
 * a cap inside one transaction seals that transaction whole. Returns the
 * events and the horizon the run actually seals up to.
 */
export async function selectBatch(
  client: pg.PoolClient,
  lower: bigint,
  horizon: bigint,
  maxEvents: number,
): Promise<{ selected: Record<string, unknown>[]; horizon: bigint }> {
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT ${eventSelectList('e')}
       FROM audit.events e
      WHERE e.writer_xid >= $1::xid8 AND e.writer_xid < $2::xid8
      ORDER BY e.writer_xid, e.id
      LIMIT $3`,
    [lower.toString(), horizon.toString(), maxEvents + 1],
  );
  let selected = rows;
  if (rows.length > maxEvents) {
    const cut = BigInt(rows[maxEvents]!.writer_xid as string);
    const first = BigInt(rows[0]!.writer_xid as string);
    if (cut === first) {
      // One transaction holds more than the cap: seal it whole.
      const { rows: whole } = await client.query<Record<string, unknown>>(
        `SELECT ${eventSelectList('e')} FROM audit.events e
          WHERE e.writer_xid = $1::xid8 ORDER BY e.id`,
        [cut.toString()],
      );
      selected = whole;
      horizon = cut + 1n;
    } else {
      selected = rows.filter((row) => BigInt(row.writer_xid as string) < cut);
      horizon = cut;
    }
  }
  return { selected, horizon };
}

/** One event's record and hash, or undefined (quarantined, with an alert) when it cannot be encoded. */
function encodedEvent(
  row: Record<string, unknown>,
  alerts: AuditAlert[],
): { record: AuditEventRecord; hash: Buffer } | undefined {
  const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : undefined;
  const eventId = typeof row.id === 'string' ? row.id : undefined;
  try {
    const record = eventRecordFromRow(row);
    if (REQUIRED_FIELDS.some((field) => record[field] === null)) throw new Error('missing');
    return { record, hash: eventHash(record) };
  } catch {
    alerts.push({
      code: 'event-unencodable',
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(eventId === undefined ? {} : { eventId }),
      message: 'an event could not be encoded and was left unsealed',
    });
    return undefined;
  }
}

/** Alerts for details that break their rules; the event is still sealed. */
function detailAlerts(
  record: AuditEventRecord,
  schemas: Awaited<ReturnType<typeof loadDetailSchemas>>,
  alerts: AuditAlert[],
): void {
  let violation: string | null;
  try {
    violation = plainDetailsViolation(record, schemas);
  } catch {
    violation = 'plain details could not be checked';
  }
  if (violation !== null) {
    alerts.push({
      code: 'plain-details-violation',
      tenantId: record.tenant_id!,
      eventId: record.id!,
      message: violation,
    });
  }
  if (record.details_dek_id !== null && (record.details === null || !isEnvelope(record.details))) {
    alerts.push({
      code: 'encrypted-details-without-envelope',
      tenantId: record.tenant_id!,
      eventId: record.id!,
      message: 'encrypted details do not hold the key-store envelope',
    });
  }
}

/** The batch's encodable events per tenant stream, in order, with the run's alerts. */
export async function groupByStream(
  client: pg.PoolClient,
  selected: readonly Record<string, unknown>[],
): Promise<{
  alerts: AuditAlert[];
  byStream: Map<string, { record: AuditEventRecord; hash: Buffer }[]>;
  quarantined: number;
}> {
  const alerts: AuditAlert[] = [];
  const byStream = new Map<string, { record: AuditEventRecord; hash: Buffer }[]>();
  let quarantined = 0;
  const schemas = selected.length > 0 ? await loadDetailSchemas(client) : new Map();
  for (const row of selected) {
    const encoded = encodedEvent(row, alerts);
    if (encoded === undefined) {
      quarantined += 1;
      continue;
    }
    detailAlerts(encoded.record, schemas, alerts);
    const list = byStream.get(encoded.record.tenant_id!) ?? [];
    list.push(encoded);
    byStream.set(encoded.record.tenant_id!, list);
  }
  return { alerts, byStream, quarantined };
}

/** Halting alerts for the streams whose database state is behind their anchored head. */
export function streamsBehindAnchor(
  streams: readonly string[],
  anchored: ReadonlyMap<string, AnchoredHead>,
  states: ReadonlyMap<string, StreamState>,
): AuditAlert[] {
  return streams
    .filter((tenantId) => {
      const head = anchored.get(tenantId);
      if (head === undefined) return false;
      const state = states.get(tenantId);
      return (
        state === undefined ||
        state.lastSealNo < head.sealNo ||
        (state.lastSealNo === head.sealNo && !state.lastSealHash.equals(head.sealHash))
      );
    })
    .map((tenantId): AuditAlert => ({
      code: 'stream-behind-anchor',
      tenantId,
      message: 'the database is behind the anchored head of this stream; sealing is halted',
    }));
}

/** The streams with new events and those whose last seal is older than `emptyAfterMicros`, sorted. */
export function streamsToSeal(
  byStream: ReadonlyMap<string, unknown>,
  states: ReadonlyMap<string, StreamState>,
  sealedAt: bigint,
  emptyAfterMicros: bigint,
): string[] {
  const due = [...states]
    .filter(([, state]) => sealedAt - state.lastPeriodEnd >= emptyAfterMicros)
    .map(([tenantId]) => tenantId);
  return [...new Set([...byStream.keys(), ...due])].sort();
}
