import type pg from 'pg';
import { FORMAT_VERSION } from '../chain/encoding.js';
import type { PreparedSeal } from './seal-batch.js';

// The writes of one prepared seal (Milestone 0; D12), split from sealer.ts:
// its chain entries, the seal row and the stream's sealer state, all in the
// sealing run's transaction.

/** The run's horizon (every xid below it has ended) and the database clock, in microseconds. */
export async function sealClock(
  client: pg.PoolClient,
): Promise<{ horizon: bigint; sealedAt: bigint }> {
  const { rows: horizonRows } = await client.query<{ horizon: string; now_us: string }>(
    `SELECT pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text AS horizon,
            (extract(epoch FROM pg_catalog.now()) * 1000000)::bigint::text AS now_us`,
  );
  return {
    horizon: BigInt(horizonRows[0]!.horizon),
    sealedAt: BigInt(horizonRows[0]!.now_us),
  };
}

/** The seal's chain entries, one per event, numbered from its first sequence number. */
async function insertChainEntries(client: pg.PoolClient, seal: PreparedSeal): Promise<void> {
  const { content, events } = seal;
  if (events.length > 0) {
    await client.query(
      `INSERT INTO audit.chain_entries (tenant_id, event_id, seq, event_hash, seal_no)
       SELECT $1::uuid, u.event_id, u.seq, u.event_hash, $5::bigint
         FROM unnest($2::uuid[], $3::bigint[], $4::bytea[]) AS u (event_id, seq, event_hash)`,
      [
        content.tenantId,
        events.map((event) => event.id),
        events.map((_, index) => (content.firstSeq + BigInt(index)).toString()),
        events.map((event) => event.hash),
        content.sealNo.toString(),
      ],
    );
  }
}

/** The signed seal row. */
async function insertSeal(client: pg.PoolClient, seal: PreparedSeal): Promise<void> {
  const { content, hash, signature } = seal;
  await client.query(
    `INSERT INTO audit.seals (tenant_id, seal_no, cluster_code, format_version, first_seq,
                              last_seq, event_count, xid_from, xid_to, merkle_root,
                              prev_seal_hash, seal_hash, signature, kms_key_id,
                              signature_algorithm, period_start, period_end, sealed_at)
     VALUES ($1::uuid, $2::bigint, $3, $4, $5::bigint, $6::bigint, $7::bigint, $8::xid8,
             $9::xid8, $10, $11, $12, $13, $14, $15,
             ('epoch'::timestamptz + $16::bigint * interval '1 microsecond'),
             ('epoch'::timestamptz + $17::bigint * interval '1 microsecond'),
             ('epoch'::timestamptz + $18::bigint * interval '1 microsecond'))`,
    [
      content.tenantId,
      content.sealNo.toString(),
      content.clusterCode,
      FORMAT_VERSION,
      content.firstSeq.toString(),
      content.lastSeq.toString(),
      content.eventCount.toString(),
      content.xidFrom.toString(),
      content.xidTo.toString(),
      content.merkleRoot,
      content.prevSealHash,
      hash,
      signature,
      content.keyId,
      content.algorithm,
      content.periodStart.toString(),
      content.periodEnd.toString(),
      content.sealedAt.toString(),
    ],
  );
}

/** The stream's sealer state after the seal. */
async function upsertSealerState(
  client: pg.PoolClient,
  seal: PreparedSeal,
  horizon: bigint,
): Promise<void> {
  const { content, hash } = seal;
  await client.query(
    `INSERT INTO audit.sealer_state (tenant_id, last_xid, last_seq, last_seal_no,
                                     last_seal_hash, last_period_end, updated_at)
     VALUES ($1::uuid, $2::xid8, $3::bigint, $4::bigint, $5,
             ('epoch'::timestamptz + $6::bigint * interval '1 microsecond'), pg_catalog.now())
     ON CONFLICT (tenant_id) DO UPDATE
       SET last_xid = EXCLUDED.last_xid, last_seq = EXCLUDED.last_seq,
           last_seal_no = EXCLUDED.last_seal_no, last_seal_hash = EXCLUDED.last_seal_hash,
           last_period_end = EXCLUDED.last_period_end, updated_at = EXCLUDED.updated_at`,
    [
      content.tenantId,
      horizon.toString(),
      content.lastSeq.toString(),
      content.sealNo.toString(),
      hash,
      content.sealedAt.toString(),
    ],
  );
}

/** Writes the seal's chain entries, the seal and the stream's state in `client`'s transaction. */
export async function writeSeal(
  client: pg.PoolClient,
  seal: PreparedSeal,
  horizon: bigint,
): Promise<void> {
  await insertChainEntries(client, seal);
  await insertSeal(client, seal);
  await upsertSealerState(client, seal, horizon);
}
