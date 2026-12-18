import { createHash } from 'node:crypto';

// Canonical binary encoding of audit events and seals, version 1 (database
// design D12). Hashes are taken over these bytes, never over jsonb or text
// output, so they do not change with server settings or driver versions:
// UUIDs as 16 bytes, timestamps as signed 64-bit microseconds, integers as
// signed 64-bit, xid8 as unsigned 64-bit, text as the exact stored UTF-8
// bytes, length-prefixed (no Unicode normalization: the hash must cover
// exactly what the database holds), bytes length-prefixed. Every field starts with a presence byte, so a
// NULL never equals an empty value. Changing anything here needs a new
// format version: the verifier must keep reading old seals.

export const FORMAT_VERSION = 1;

export type FieldType = 'uuid' | 'text' | 'int' | 'micros' | 'xid' | 'bytes';

/** Every column of audit.events, in hashing order. Never reorder. */
export const AUDIT_EVENT_FIELDS = [
  { name: 'tenant_id', type: 'uuid' },
  { name: 'id', type: 'uuid' },
  { name: 'writer_xid', type: 'xid' },
  { name: 'occurred_at', type: 'micros' },
  { name: 'recorded_at', type: 'micros' },
  { name: 'schema_version', type: 'int' },
  { name: 'category', type: 'text' },
  { name: 'action', type: 'text' },
  { name: 'outcome', type: 'text' },
  { name: 'reason_code', type: 'text' },
  { name: 'severity', type: 'text' },
  { name: 'actor_type', type: 'text' },
  { name: 'actor_id', type: 'uuid' },
  { name: 'actor_session_id', type: 'text' },
  { name: 'auth_method', type: 'text' },
  { name: 'mfa_level', type: 'text' },
  { name: 'role_grant_id', type: 'uuid' },
  { name: 'on_behalf_of_actor_id', type: 'uuid' },
  { name: 'agent_config_version_id', type: 'uuid' },
  { name: 'agent_run_id', type: 'uuid' },
  { name: 'target_type', type: 'text' },
  { name: 'target_id', type: 'uuid' },
  { name: 'target_tenant_id', type: 'uuid' },
  { name: 'acting_scope_tenant_id', type: 'uuid' },
  { name: 'request_id', type: 'uuid' },
  { name: 'correlation_id', type: 'uuid' },
  { name: 'route', type: 'text' },
  { name: 'context_key_id', type: 'text' },
  { name: 'src_ip_enc', type: 'bytes' },
  { name: 'user_agent_enc', type: 'bytes' },
  { name: 'subject_person_id', type: 'uuid' },
  { name: 'details_dek_id', type: 'text' },
  { name: 'details', type: 'bytes' },
] as const satisfies readonly { name: string; type: FieldType }[];

export type AuditEventField = (typeof AUDIT_EVENT_FIELDS)[number];
type ValueOf<T extends FieldType> = T extends 'uuid' | 'text'
  ? string
  : T extends 'bytes'
    ? Buffer
    : bigint;

/** One audit.events row, read with exact types (see eventSelectList). */
export type AuditEventRecord = {
  readonly [F in AuditEventField as F['name']]: ValueOf<F['type']> | null;
};

/**
 * The SELECT list that reads every field with exact types: timestamps as
 * integer microseconds and xid8 as text, so nothing is rounded.
 */
export function eventSelectList(alias: string): string {
  return AUDIT_EVENT_FIELDS.map(({ name, type }) => {
    const column = `${alias}.${name}`;
    switch (type) {
      case 'uuid':
      case 'xid':
        return `${column}::text AS ${name}`;
      case 'micros':
        // NULL for a non-finite value, which the sealer then quarantines
        // instead of failing the whole query.
        return `CASE WHEN pg_catalog.isfinite(${column}) THEN (extract(epoch FROM ${column}) * 1000000)::bigint::text END AS ${name}`;
      case 'int':
        return `${column}::text AS ${name}`;
      default:
        return `${column} AS ${name}`;
    }
  }).join(', ');
}

/** Converts a row read with eventSelectList into typed values. */
export function eventRecordFromRow(row: Record<string, unknown>): AuditEventRecord {
  const record: Record<string, unknown> = {};
  for (const { name, type } of AUDIT_EVENT_FIELDS) {
    const value = row[name];
    if (value === null || value === undefined) {
      record[name] = null;
    } else if (type === 'xid' || type === 'micros' || type === 'int') {
      record[name] = BigInt(value as string);
    } else {
      record[name] = value;
    }
  }
  return record as AuditEventRecord;
}

class Writer {
  private readonly parts: Buffer[] = [];

  bytes(value: Uint8Array): void {
    this.parts.push(Buffer.from(value));
  }
  u8(value: number): void {
    this.parts.push(Buffer.from([value]));
  }
  u32(value: number): void {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value);
    this.parts.push(buffer);
  }
  i64(value: bigint): void {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(value);
    this.parts.push(buffer);
  }
  u64(value: bigint): void {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(value);
    this.parts.push(buffer);
  }
  text(value: string): void {
    const bytes = Buffer.from(value, 'utf8');
    this.u32(bytes.length);
    this.parts.push(bytes);
  }
  blob(value: Uint8Array): void {
    this.u32(value.length);
    this.bytes(value);
  }
  uuid(value: string): void {
    const hex = value.replace(/-/g, '');
    if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new TypeError('not a UUID');
    this.parts.push(Buffer.from(hex, 'hex'));
  }
  result(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function writeField(writer: Writer, name: string, type: FieldType, value: unknown): void {
  if (value === null) {
    writer.u8(0);
    return;
  }
  writer.u8(1);
  const fail = (): never => {
    throw new TypeError(`audit field ${name} must be of type ${type}`);
  };
  switch (type) {
    case 'uuid':
      if (typeof value !== 'string') fail();
      writer.uuid(value as string);
      break;
    case 'text':
      if (typeof value !== 'string') fail();
      writer.text(value as string);
      break;
    case 'int':
    case 'micros':
      if (typeof value !== 'bigint') fail();
      writer.i64(value as bigint);
      break;
    case 'xid':
      if (typeof value !== 'bigint') fail();
      writer.u64(value as bigint);
      break;
    case 'bytes':
      if (!(value instanceof Uint8Array)) fail();
      writer.blob(value as Uint8Array);
      break;
  }
}

const EVENT_DOMAIN = Buffer.from('IVU-AUDIT-EVENT\0', 'ascii');
const SEAL_DOMAIN = Buffer.from('IVU-AUDIT-SEAL\0', 'ascii');

function sha256(...parts: Uint8Array[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** The canonical bytes of one event (format version 1). */
export function encodeEventV1(event: AuditEventRecord): Buffer {
  const writer = new Writer();
  writer.bytes(EVENT_DOMAIN);
  writer.u32(FORMAT_VERSION);
  for (const { name, type } of AUDIT_EVENT_FIELDS) {
    writeField(writer, name, type, (event as Record<string, unknown>)[name]);
  }
  return writer.result();
}

/** SHA-256 of the canonical event bytes: the `chain_entries.event_hash`. */
export function eventHash(event: AuditEventRecord): Buffer {
  return sha256(encodeEventV1(event));
}

/**
 * Leaf of the seal's Merkle tree (RFC 6962: SHA-256 of 0x00 and the leaf
 * data). The leaf binds the stream and the sequence number to the event
 * hash, so a reordered or moved chain entry changes the root.
 */
export function leafHash(tenantId: string, seq: bigint, hash: Uint8Array): Buffer {
  const writer = new Writer();
  writer.uuid(tenantId);
  writer.u64(seq);
  writer.bytes(hash);
  return sha256(Buffer.from([0]), writer.result());
}

export const EMPTY_TREE_ROOT: Buffer = sha256();

/** RFC 6962 Merkle tree hash over leaf hashes, in sequence order. */
export function merkleRoot(leaves: readonly Buffer[]): Buffer {
  if (leaves.length === 0) return EMPTY_TREE_ROOT;
  if (leaves.length === 1) return leaves[0]!;
  let split = 1;
  while (split * 2 < leaves.length) split *= 2;
  return sha256(
    Buffer.from([1]),
    merkleRoot(leaves.slice(0, split)),
    merkleRoot(leaves.slice(split)),
  );
}

/** The previous-seal hash of a stream's first seal. */
export const GENESIS_SEAL_HASH: Buffer = Buffer.alloc(32);

/** Everything a seal signs. Timestamps are integer microseconds. */
export interface SealContent {
  readonly clusterCode: string;
  readonly tenantId: string;
  readonly sealNo: bigint;
  readonly firstSeq: bigint;
  readonly lastSeq: bigint;
  readonly eventCount: bigint;
  readonly xidFrom: bigint;
  readonly xidTo: bigint;
  readonly merkleRoot: Buffer;
  readonly prevSealHash: Buffer;
  readonly periodStart: bigint;
  readonly periodEnd: bigint;
  readonly sealedAt: bigint;
  readonly keyId: string;
  readonly algorithm: string;
}

/** SHA-256 over the canonical seal bytes: the value that is signed. */
export function sealHash(seal: SealContent): Buffer {
  const writer = new Writer();
  writer.bytes(SEAL_DOMAIN);
  writer.u32(FORMAT_VERSION);
  writer.text(seal.clusterCode);
  writer.uuid(seal.tenantId);
  writer.u64(seal.sealNo);
  writer.u64(seal.firstSeq);
  writer.u64(seal.lastSeq);
  writer.u64(seal.eventCount);
  writer.u64(seal.xidFrom);
  writer.u64(seal.xidTo);
  writer.blob(seal.merkleRoot);
  writer.blob(seal.prevSealHash);
  writer.i64(seal.periodStart);
  writer.i64(seal.periodEnd);
  writer.i64(seal.sealedAt);
  writer.text(seal.keyId);
  writer.text(seal.algorithm);
  return sha256(writer.result());
}
