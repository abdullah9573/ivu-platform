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
import type { AuditSignatureVerifier } from '../signing/audit-signer.js';
import type { VerificationFinding } from './verifier.js';

// The check of one tenant stream (Milestone 0; D12, threat model AUD-1,
// AUD-3), split from verifier.ts: every seal in order (numbering, chain,
// sequence and xid continuity, cluster, format), its chain entries and
// events (missing, modified, out of range or order), its Merkle root, hash
// and signature; then entries beyond the last seal, events no entry
// covers, and the sealer's head.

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

/** A timestamp column as microseconds since the epoch, named `<column>_us`. */
const MICROS = (column: string): string =>
  `(extract(epoch FROM ${column}) * 1000000)::bigint::text AS ${column}_us`;

/** Records one finding of the stream. */
type AddFinding = (finding: Omit<VerificationFinding, 'tenantId'>) => void;

/** Where the previous seal ended: what the next one must continue. */
interface ChainPosition {
  expectedSealNo: bigint;
  prevHash: Buffer;
  prevLastSeq: bigint;
  prevXidTo: bigint;
}

/** What the stream check needs of the verifier. */
interface StreamCheckOptions {
  readonly clusterCode: string;
  readonly signatures: AuditSignatureVerifier;
}

/** The numbering, chain, continuity, cluster and format of one seal. */
function checkSealHeader(
  seal: SealRow,
  position: ChainPosition,
  clusterCode: string,
  add: AddFinding,
): void {
  const { expectedSealNo, prevHash, prevLastSeq, prevXidTo } = position;
  const sealNo = BigInt(seal.seal_no);
  const firstSeq = BigInt(seal.first_seq);
  const xidFrom = BigInt(seal.xid_from);
  const at = { sealNo: seal.seal_no };
  if (sealNo !== expectedSealNo) add({ code: 'seal-missing', ...at });
  if (!seal.prev_seal_hash.equals(prevHash)) add({ code: 'seal-chain-broken', ...at });
  if (firstSeq !== prevLastSeq + 1n) add({ code: 'seal-sequence-gap', ...at });
  if (xidFrom !== prevXidTo) add({ code: 'seal-xid-gap', ...at });
  if (seal.cluster_code !== clusterCode) add({ code: 'seal-wrong-cluster', ...at });
  if (Number(seal.format_version) !== FORMAT_VERSION) {
    add({ code: 'seal-unknown-format', ...at });
  }
}

/** Where the walk through a seal's entries is: the next sequence number, the last (xid, event id) and the events checked. */
interface EntryCursor {
  expectedSeq: bigint;
  previousOrder: [bigint, string] | null;
  eventsChecked: number;
}

/** One chain entry and its event; returns the entry's Merkle leaf. */
function checkEntry(
  tenantId: string,
  seal: SealRow,
  entry: Record<string, unknown>,
  cursor: EntryCursor,
  add: AddFinding,
): Buffer {
  const xidFrom = BigInt(seal.xid_from);
  const xidTo = BigInt(seal.xid_to);
  const seq = BigInt(entry.entry_seq as string);
  const where = { sealNo: seal.seal_no, seq: entry.entry_seq as string };
  if (seq !== cursor.expectedSeq) add({ code: 'chain-entry-missing', ...where });
  cursor.expectedSeq = seq + 1n;
  if (entry.entry_seal_no !== seal.seal_no) add({ code: 'chain-entry-wrong-seal', ...where });
  const storedHash = entry.entry_hash as Buffer;
  const leaf = leafHash(tenantId, seq, storedHash);
  const eventId = entry.entry_event_id as string;
  if (entry.event_exists !== true) {
    add({ code: 'event-missing', ...where, eventId });
    return leaf;
  }
  cursor.eventsChecked += 1;
  const event = eventRecordFromRow(entry);
  if (!eventHash(event).equals(storedHash)) add({ code: 'event-modified', ...where, eventId });
  const xid = event.writer_xid!;
  if (xid < xidFrom || xid >= xidTo) {
    add({ code: 'event-outside-seal-range', ...where, eventId });
  }
  if (
    cursor.previousOrder !== null &&
    (xid < cursor.previousOrder[0] ||
      (xid === cursor.previousOrder[0] && eventId <= cursor.previousOrder[1]))
  ) {
    add({ code: 'event-order-mismatch', ...where, eventId });
  }
  cursor.previousOrder = [xid, eventId];
  return leaf;
}

/** The seal's chain entries and events, and its Merkle root; returns the events checked. */
async function checkSealEvents(
  client: pg.PoolClient,
  tenantId: string,
  seal: SealRow,
  add: AddFinding,
): Promise<number> {
  const lastSeq = BigInt(seal.last_seq);
  const at = { sealNo: seal.seal_no };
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
  const cursor: EntryCursor = {
    expectedSeq: BigInt(seal.first_seq),
    previousOrder: null,
    eventsChecked: 0,
  };
  for (const entry of entries) leaves.push(checkEntry(tenantId, seal, entry, cursor, add));
  if (entries.length !== Number(seal.event_count) || cursor.expectedSeq !== lastSeq + 1n) {
    add({ code: 'chain-entry-missing', ...at });
  }
  if (!merkleRoot(leaves).equals(seal.merkle_root)) add({ code: 'merkle-root-mismatch', ...at });
  return cursor.eventsChecked;
}

/** The seal's hash, recomputed from its fields, and its signature. */
async function checkSealSignature(
  tenantId: string,
  seal: SealRow,
  signatures: AuditSignatureVerifier,
  add: AddFinding,
): Promise<void> {
  const at = { sealNo: seal.seal_no };
  const sealNo = BigInt(seal.seal_no);
  const firstSeq = BigInt(seal.first_seq);
  const lastSeq = BigInt(seal.last_seq);
  const xidFrom = BigInt(seal.xid_from);
  const xidTo = BigInt(seal.xid_to);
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
  if (!(await signatures.verify(seal.kms_key_id, recomputed, seal.signature))) {
    add({ code: 'seal-signature-invalid', ...at });
  }
}

/** Entries beyond the last seal and events in the sealed range that no entry covers. */
async function checkUnchained(
  client: pg.PoolClient,
  tenantId: string,
  position: ChainPosition,
  add: AddFinding,
): Promise<void> {
  const { prevLastSeq, prevXidTo } = position;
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
}

/** The head the sealer will build on must match the last seal. */
async function checkHead(
  client: pg.PoolClient,
  tenantId: string,
  sealCount: number,
  position: ChainPosition,
  add: AddFinding,
): Promise<void> {
  const { expectedSealNo, prevHash, prevLastSeq, prevXidTo } = position;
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
  if (head === undefined && sealCount === 0) return;
  if (
    head === undefined ||
    BigInt(head.last_seal_no) !== expectedSealNo - 1n ||
    BigInt(head.last_seq) !== prevLastSeq ||
    BigInt(head.last_xid) !== prevXidTo ||
    !head.last_seal_hash.equals(prevHash)
  ) {
    add({ code: 'state-mismatch' });
  }
}

/** Checks one stream; findings are added to `findings`. Returns the events checked. */
export async function checkStream(
  client: pg.PoolClient,
  tenantId: string,
  findings: VerificationFinding[],
  options: StreamCheckOptions,
): Promise<number> {
  const add: AddFinding = (finding) => {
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
  const position: ChainPosition = {
    expectedSealNo: 1n,
    prevHash: GENESIS_SEAL_HASH,
    prevLastSeq: 0n,
    prevXidTo: 0n,
  };
  let eventsChecked = 0;
  for (const seal of seals) {
    checkSealHeader(seal, position, options.clusterCode, add);
    eventsChecked += await checkSealEvents(client, tenantId, seal, add);
    await checkSealSignature(tenantId, seal, options.signatures, add);
    position.expectedSealNo = BigInt(seal.seal_no) + 1n;
    position.prevHash = seal.seal_hash;
    position.prevLastSeq = BigInt(seal.last_seq);
    position.prevXidTo = BigInt(seal.xid_to);
  }
  await checkUnchained(client, tenantId, position, add);
  await checkHead(client, tenantId, seals.length, position, add);
  return eventsChecked;
}
