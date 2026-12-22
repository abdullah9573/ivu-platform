import type pg from 'pg';
import { withTransactionContext, type DatabaseClients } from '../../db/index.js';
import { connect, createTestClients, type TestDatabase } from '../../db/testing/test-database.js';
import {
  eventHash,
  eventRecordFromRow,
  eventSelectList,
  leafHash,
  merkleRoot,
  sealHash,
} from '../chain/encoding.js';
import type { AuditSignatureVerifier, AuditSigner } from '../signing/audit-signer.js';
import { InMemoryAuditAnchor } from '../testing/in-memory-anchor.js';
import { createLocalFakeSigner } from '../testing/local-fake-signer.js';
import {
  newTenantId,
  sampleEvent,
  tamper,
  waitForSealableEvents,
  writeEvents,
} from '../testing/audit-fixtures.js';
import { writeAuditEvent } from '../writer/audit-writer.js';
import { ADVISORY_LOCK_KEYS, ADVISORY_LOCK_NAMESPACE } from '../../db/advisory-locks.js';
import { AuditSealer, SEALER_LOCK, type AuditAlert, type SealRunResult } from './sealer.js';
import { AuditVerifier, type VerificationFindingCode } from './verifier.js';

// Stage 2 of the audit seal against real PostgreSQL (database design D12;
// Milestone 0 task 9 "done when"; threat model AUD-1, AUD-3, AUD-4, TOP-7;
// SEC-07). The sealer and verifier run as app_audit_sealer.

interface Harness {
  migrator: pg.Client;
  api: DatabaseClients;
  sealerClients: DatabaseClients;
  sealer: AuditSealer;
  verifier: AuditVerifier;
  signer: AuditSigner;
  signatures: AuditSignatureVerifier;
  anchor: InMemoryAuditAnchor;
  alerts: AuditAlert[];
}

async function harness(database: TestDatabase, emptySealAfterMs = 3_600_000): Promise<Harness> {
  const { signer, verifier: signatures } = createLocalFakeSigner({ environment: 'test' });
  const alerts: AuditAlert[] = [];
  const anchor = new InMemoryAuditAnchor({ environment: 'test' });
  const sealerClients = createTestClients('app_audit_sealer', database);
  return {
    migrator: await connect('app_migrator', database),
    api: createTestClients('app_api', database),
    sealerClients,
    sealer: new AuditSealer(sealerClients.writerPool, {
      clusterCode: 'local',
      signer,
      anchor,
      emptySealAfterMs,
      alert: (alert) => alerts.push(alert),
    }),
    verifier: new AuditVerifier(sealerClients.writerPool, {
      clusterCode: 'local',
      signatures,
      anchor,
      alert: (alert) => alerts.push(alert),
    }),
    signer,
    signatures,
    anchor,
    alerts,
  };
}

async function close(h: Harness): Promise<void> {
  await h.api.close();
  await h.sealerClients.close();
  await h.migrator.end();
}

async function chain(h: Harness, tenantId: string): Promise<{ seq: string; event_id: string }[]> {
  const { rows } = await h.sealerClients.writerPool.query<{ seq: string; event_id: string }>(
    'SELECT seq::text, event_id::text FROM audit.chain_entries WHERE tenant_id = $1 ORDER BY seq',
    [tenantId],
  );
  return rows;
}

/**
 * Runs the sealer once every event committed so far is below the horizon.
 * The horizon is cluster-wide, so a transaction anywhere on the shared test
 * server can hold it back for a moment; without the wait, a run made just
 * then seals nothing and an assertion on that run fails at random.
 */
async function seal(h: Harness, sealer: AuditSealer = h.sealer): Promise<SealRunResult> {
  await waitForSealableEvents(h.sealerClients.writerPool);
  return sealer.sealOnce();
}

async function codes(h: Harness, tenantId: string): Promise<VerificationFindingCode[]> {
  const result = await h.verifier.verifyStream(tenantId);
  return [...new Set(result.findings.map((finding) => finding.code))].sort();
}

describe('audit sealer (D12)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await harness('scratch_audit');
  });

  afterAll(async () => {
    await close(h);
  });

  it('seals committed events into a gap-free chain with a signed seal, and the verifier passes', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 3);

    const result = await seal(h);

    expect(result.status).toBe('done');
    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2', '3']);
    const verification = await h.verifier.verifyStream(tenant);
    expect(verification).toMatchObject({ result: 'pass', eventsChecked: 3, findings: [] });
  });

  it('leaves no sequence gap after a rolled-back transaction', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 1);
    await expect(
      withTransactionContext(
        h.api.writer,
        { tenantIds: [tenant], personId: null, scopeAll: false },
        async (tx) => {
          await writeAuditEvent(tx, sampleEvent(tenant));
          throw new Error('business rule failed after the audit insert');
        },
      ),
    ).rejects.toThrow(/business rule failed/);
    await writeEvents(h.api, tenant, 1);

    await seal(h);

    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2']);
    expect((await h.verifier.verifyStream(tenant)).result).toBe('pass');
  });

  it('seals an event from a transaction that commits late, once and in commit-safe order', async () => {
    const tenant = newTenantId();
    const late = await connect('app_api', 'scratch_audit');
    try {
      await late.query('BEGIN');
      await late.query(`SET LOCAL app.tenant_ids = '{${tenant}}'`);
      await late.query(
        `INSERT INTO audit.events (tenant_id, occurred_at, category, action, outcome, actor_type, actor_id)
         VALUES ($1, now(), 'admin', 'core.tenant.created', 'success', 'person',
                 '01900000-0000-7000-8000-0000000000a1')`,
        [tenant],
      );
      await writeEvents(h.api, tenant, 1);

      // The open transaction holds the horizon: nothing of this stream above it is sealed yet.
      // No seal() here: its wait would never end while this transaction is open.
      await h.sealer.sealOnce();
      expect(await chain(h, tenant)).toEqual([]);

      await late.query('COMMIT');
    } finally {
      await late.end();
    }
    await seal(h);

    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2']);
    expect((await h.verifier.verifyStream(tenant)).result).toBe('pass');
  });

  it('writes empty-period seals so that "nothing happened" is provable', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 1);
    await seal(h);
    const eager = new AuditSealer(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signer: h.signer,
      anchor: h.anchor,
      emptySealAfterMs: 0,
    });

    const result = await seal(h, eager);

    expect(result.status === 'done' && result.emptySeals).toBeGreaterThanOrEqual(1);
    const { rows } = await h.sealerClients.writerPool.query<{ event_count: string }>(
      'SELECT event_count::text FROM audit.seals WHERE tenant_id = $1 ORDER BY seal_no',
      [tenant],
    );
    expect(rows.map((row) => row.event_count)).toEqual(['1', '0']);
  });

  it('uses the reserved two-key advisory lock (IVU namespace, key 2)', () => {
    expect(SEALER_LOCK).toEqual({ namespace: 738_685, key: 2 });
  });

  it('runs one sealer per cluster: a second instance returns busy while the lock is held', async () => {
    const holder = await connect('app_audit_sealer', 'scratch_audit');
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [
        ADVISORY_LOCK_NAMESPACE,
        ADVISORY_LOCK_KEYS.auditSealer,
      ]);

      await expect(h.sealer.sealOnce()).resolves.toEqual({ status: 'busy' });
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
  });

  it('lets the audit reader see only the streams in its tenant scope (AUD-6)', async () => {
    const own = newTenantId();
    const other = newTenantId();
    await writeEvents(h.api, own, 1);
    await writeEvents(h.api, other, 1);
    await seal(h);
    const reader = await connect('app_audit_reader', 'scratch_audit');
    try {
      await reader.query('BEGIN');
      await reader.query(`SET LOCAL app.tenant_ids = '{${own}}'`);
      const { rows } = await reader.query<{ tenant_id: string }>(
        'SELECT DISTINCT tenant_id::text FROM audit.seals WHERE tenant_id = ANY($1::uuid[])',
        [[own, other]],
      );
      expect(rows.map((row) => row.tenant_id)).toEqual([own]);
      await reader.query('COMMIT');
    } finally {
      await reader.end();
    }
  });

  it('verifies every stream of the cluster and records the result', async () => {
    await seal(h);

    const result = await h.verifier.verifyAll();

    expect(result.findings).toEqual([]);
    expect(result.result).toBe('pass');
    const { rows } = await h.sealerClients.writerPool.query<{ result: string }>(
      "SELECT result FROM audit.verifications WHERE scope = 'full' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0]?.result).toBe('pass');
  });

  it('publishes the signed head of every sealed stream to the anchor', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 2);

    await seal(h);

    const head = (await h.anchor.latestHeads('local')).get(tenant);
    expect(head?.sealNo).toBe(1n);
    const { rows } = await h.sealerClients.writerPool.query<{ seal_hash: Buffer }>(
      'SELECT seal_hash FROM audit.seals WHERE tenant_id = $1 AND seal_no = 1',
      [tenant],
    );
    expect(head?.sealHash.equals(rows[0]!.seal_hash)).toBe(true);
  });

  it('caps a run at maxEventsPerRun without splitting a transaction, and continues next run', async () => {
    await seal(h);
    const tenant = newTenantId();
    for (let index = 0; index < 3; index += 1) await writeEvents(h.api, tenant, 1);
    const capped = new AuditSealer(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signer: h.signer,
      anchor: h.anchor,
      maxEventsPerRun: 2,
    });

    const first = await seal(h, capped);
    expect(first.status === 'done' && first.eventsSealed).toBe(2);
    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2']);

    await seal(h, capped);
    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2', '3']);
    expect((await h.verifier.verifyStream(tenant)).result).toBe('pass');
  });

  it('seals a transaction bigger than the cap whole', async () => {
    await seal(h);
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 3);
    const capped = new AuditSealer(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signer: h.signer,
      anchor: h.anchor,
      maxEventsPerRun: 2,
    });

    await seal(h, capped);

    expect((await chain(h, tenant)).map((entry) => entry.seq)).toEqual(['1', '2', '3']);
  });

  it('alerts after a run of busy results (a stuck lock holder stops sealing)', async () => {
    const alerts: AuditAlert[] = [];
    const watched = new AuditSealer(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signer: h.signer,
      anchor: h.anchor,
      busyAlertAfter: 2,
      alert: (alert) => alerts.push(alert),
    });
    const holder = await connect('app_audit_sealer', 'scratch_audit');
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [
        ADVISORY_LOCK_NAMESPACE,
        ADVISORY_LOCK_KEYS.auditSealer,
      ]);
      await watched.sealOnce();
      expect(alerts).toEqual([]);
      await watched.sealOnce();
      expect(alerts.map((alert) => alert.code)).toEqual(['sealer-busy']);
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
  });

  it('stores verification results as codes and counts only, never event ids', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 1);
    const strict = new AuditVerifier(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signatures: createLocalFakeSigner({ environment: 'test' }).verifier,
      anchor: h.anchor,
      unsealedAfterMs: 0,
      alert: () => undefined,
    });

    await strict.checkUnsealed();

    const { rows } = await h.sealerClients.writerPool.query<{ details: unknown }>(
      "SELECT details FROM audit.verifications WHERE scope = 'unsealed' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0]?.details).toEqual([{ code: 'event-unsealed', count: expect.any(Number) }]);
    expect(JSON.stringify(rows[0]?.details)).not.toContain(tenant);
    await seal(h);
  });
});

describe('audit verifier detects tampering (D12, threat model AUD-1, AUD-3)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await harness('scratch_audit_tamper');
  });

  afterAll(async () => {
    await close(h);
  });

  async function sealedStream(count = 3): Promise<{ tenant: string; ids: string[] }> {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, count);
    await seal(h);
    expect((await h.verifier.verifyStream(tenant)).result).toBe('pass');
    return { tenant, ids: (await chain(h, tenant)).map((entry) => entry.event_id) };
  }

  it('detects a modified event', async () => {
    const { tenant, ids } = await sealedStream();
    await tamper(
      h.migrator,
      `UPDATE audit.events SET reason_code = 'tampered' WHERE tenant_id = '${tenant}' AND id = '${ids[1]}'`,
    );

    expect(await codes(h, tenant)).toEqual(['event-modified']);
  });

  it('detects a deleted event', async () => {
    const { tenant, ids } = await sealedStream();
    await tamper(
      h.migrator,
      `DELETE FROM audit.events WHERE tenant_id = '${tenant}' AND id = '${ids[0]}'`,
    );

    expect(await codes(h, tenant)).toEqual(['event-missing']);
  });

  it('detects reordered chain entries', async () => {
    const { tenant } = await sealedStream();
    await tamper(
      h.migrator,
      `UPDATE audit.chain_entries SET seq = CASE seq WHEN 1 THEN 2 ELSE 1 END
        WHERE tenant_id = '${tenant}' AND seq IN (1, 2)`,
    );

    expect(await codes(h, tenant)).toEqual(
      expect.arrayContaining(['event-order-mismatch', 'merkle-root-mismatch']),
    );
  });

  it('detects an event whose chain entry was removed (an event slipped into a sealed range)', async () => {
    const { tenant, ids } = await sealedStream();
    await tamper(
      h.migrator,
      `DELETE FROM audit.chain_entries WHERE tenant_id = '${tenant}' AND event_id = '${ids[2]}'`,
    );

    expect(await codes(h, tenant)).toEqual(
      expect.arrayContaining(['chain-entry-missing', 'event-not-in-chain', 'merkle-root-mismatch']),
    );
  });

  it('detects a deleted seal', async () => {
    const { tenant } = await sealedStream(1);
    await writeEvents(h.api, tenant, 1);
    await seal(h);
    await tamper(
      h.migrator,
      `DELETE FROM audit.seals WHERE tenant_id = '${tenant}' AND seal_no = 1`,
    );

    expect(await codes(h, tenant)).toEqual(
      expect.arrayContaining(['seal-chain-broken', 'seal-missing', 'seal-sequence-gap']),
    );
  });

  it('detects a fully recomputed rewrite by its signature (the attacker lacks the signing key)', async () => {
    const { tenant, ids } = await sealedStream();
    await tamper(
      h.migrator,
      `UPDATE audit.events SET reason_code = 'rewritten' WHERE tenant_id = '${tenant}' AND id = '${ids[0]}'`,
    );
    // Recompute the event hash, the Merkle root and the seal hash, as an
    // attacker with database rights could; only the signature cannot be redone.
    await h.migrator.query('BEGIN');
    await h.migrator.query('ALTER TABLE audit.events NO FORCE ROW LEVEL SECURITY');
    const { rows } = await h.migrator.query<Record<string, unknown>>(
      `SELECT ${eventSelectList('e')} FROM audit.events e WHERE e.tenant_id = $1 ORDER BY e.writer_xid, e.id`,
      [tenant],
    );
    await h.migrator.query('ROLLBACK');
    const hashes = rows.map((row) => eventHash(eventRecordFromRow(row)));
    const root = merkleRoot(hashes.map((hash, index) => leafHash(tenant, BigInt(index + 1), hash)));
    const { rows: sealRows } = await h.sealerClients.writerPool.query<{
      prev_seal_hash: Buffer;
      kms_key_id: string;
      xid_to: string;
      period_start_us: string;
      period_end_us: string;
      sealed_at_us: string;
    }>(
      `SELECT prev_seal_hash, kms_key_id, xid_to::text,
              (extract(epoch FROM period_start) * 1000000)::bigint::text AS period_start_us,
              (extract(epoch FROM period_end) * 1000000)::bigint::text AS period_end_us,
              (extract(epoch FROM sealed_at) * 1000000)::bigint::text AS sealed_at_us
         FROM audit.seals WHERE tenant_id = $1 AND seal_no = 1`,
      [tenant],
    );
    const seal = sealRows[0]!;
    const forgedHash = sealHash({
      clusterCode: 'local',
      tenantId: tenant,
      sealNo: 1n,
      firstSeq: 1n,
      lastSeq: 3n,
      eventCount: 3n,
      xidFrom: 0n,
      xidTo: BigInt(seal.xid_to),
      merkleRoot: root,
      prevSealHash: seal.prev_seal_hash,
      periodStart: BigInt(seal.period_start_us),
      periodEnd: BigInt(seal.period_end_us),
      sealedAt: BigInt(seal.sealed_at_us),
      keyId: seal.kms_key_id,
      algorithm: 'ed25519',
    });
    const updates = hashes
      .map(
        (hash, index) =>
          `UPDATE audit.chain_entries SET event_hash = '\\x${hash.toString('hex')}'
            WHERE tenant_id = '${tenant}' AND seq = ${index + 1};`,
      )
      .join('\n');
    await tamper(
      h.migrator,
      `${updates}
       UPDATE audit.seals SET merkle_root = '\\x${root.toString('hex')}',
                              seal_hash = '\\x${forgedHash.toString('hex')}'
        WHERE tenant_id = '${tenant}' AND seal_no = 1;
       UPDATE audit.sealer_state SET last_seal_hash = '\\x${forgedHash.toString('hex')}'
        WHERE tenant_id = '${tenant}';`,
    );

    // The signature fails, and the anchored head no longer matches either.
    expect(await codes(h, tenant)).toEqual(['anchor-head-mismatch', 'seal-signature-invalid']);
  });

  it('detects a cut-off tail through the anchored head (AUTO-1)', async () => {
    const { tenant } = await sealedStream(1);
    await writeEvents(h.api, tenant, 1);
    await seal(h);
    // Remove seal 2 and its entry, and roll the head back to seal 1: the
    // database alone is consistent again.
    const { rows } = await h.sealerClients.writerPool.query<{
      seal_hash: Buffer;
      xid_to: string;
    }>('SELECT seal_hash, xid_to::text FROM audit.seals WHERE tenant_id = $1 AND seal_no = 1', [
      tenant,
    ]);
    await tamper(
      h.migrator,
      `DELETE FROM audit.chain_entries WHERE tenant_id = '${tenant}' AND seq = 2;
       DELETE FROM audit.events e WHERE e.tenant_id = '${tenant}'
         AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                          WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id);
       DELETE FROM audit.seals WHERE tenant_id = '${tenant}' AND seal_no = 2;
       UPDATE audit.sealer_state SET last_seq = 1, last_seal_no = 1,
              last_seal_hash = '\\x${rows[0]!.seal_hash.toString('hex')}',
              last_xid = '${rows[0]!.xid_to}'
        WHERE tenant_id = '${tenant}';`,
    );

    expect(await codes(h, tenant)).toEqual(['anchor-head-missing']);
  });

  it('halts instead of sealing a rewritten tail behind a newer anchored head (S1)', async () => {
    const { tenant } = await sealedStream(1);
    const { rows: first } = await h.sealerClients.writerPool.query<{
      seal_hash: Buffer;
      xid_to: string;
      last_seq: string;
    }>(
      'SELECT seal_hash, xid_to::text, last_seq::text FROM audit.seals WHERE tenant_id = $1 AND seal_no = 1',
      [tenant],
    );
    await writeEvents(h.api, tenant, 1);
    await seal(h);
    expect((await h.anchor.latestHeads('local')).get(tenant)?.sealNo).toBe(2n);
    // Fork: drop seal 2 with its entries and events and rewind the head, so
    // the database alone looks like a stream that ends at seal 1.
    await tamper(
      h.migrator,
      `DELETE FROM audit.chain_entries WHERE tenant_id = '${tenant}' AND seal_no = 2;
       DELETE FROM audit.events e WHERE e.tenant_id = '${tenant}'
         AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                          WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id);
       DELETE FROM audit.seals WHERE tenant_id = '${tenant}' AND seal_no = 2;
       UPDATE audit.sealer_state SET last_seq = ${first[0]!.last_seq}, last_seal_no = 1,
              last_seal_hash = '\\x${first[0]!.seal_hash.toString('hex')}',
              last_xid = '${first[0]!.xid_to}'
        WHERE tenant_id = '${tenant}';`,
    );
    const halted: AuditAlert[] = [];
    const watched = new AuditSealer(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signer: h.signer,
      anchor: h.anchor,
      alert: (alert) => halted.push(alert),
    });

    // Sealing twice would rebuild seals 2 and 3 over a different history.
    await writeEvents(h.api, tenant, 1);
    const once = await watched.sealOnce();
    await writeEvents(h.api, tenant, 1);
    const twice = await watched.sealOnce();

    for (const result of [once, twice]) {
      expect(result).toEqual({
        status: 'halted',
        alerts: [expect.objectContaining({ code: 'stream-behind-anchor', tenantId: tenant })],
      });
    }
    expect(halted.map((alert) => alert.code)).toContain('stream-behind-anchor');
    const { rows: seals } = await h.sealerClients.writerPool.query<{ seal_no: string }>(
      'SELECT seal_no::text FROM audit.seals WHERE tenant_id = $1 ORDER BY seal_no',
      [tenant],
    );
    expect(seals.map((seal) => seal.seal_no)).toEqual(['1']);
    // Clean up for the next tests in this database: drop the fork's events.
    await tamper(
      h.migrator,
      `DELETE FROM audit.events e WHERE e.tenant_id = '${tenant}'
         AND NOT EXISTS (SELECT 1 FROM audit.chain_entries c
                          WHERE c.tenant_id = e.tenant_id AND c.event_id = e.id);
       DELETE FROM audit.chain_entries WHERE tenant_id = '${tenant}';
       DELETE FROM audit.events WHERE tenant_id = '${tenant}';
       DELETE FROM audit.seals WHERE tenant_id = '${tenant}';
       DELETE FROM audit.sealer_state WHERE tenant_id = '${tenant}';`,
    );
  });

  it('quarantines an event it cannot encode and still seals the other streams (AUTO-3)', async () => {
    const bad = newTenantId();
    const good = newTenantId();
    await h.migrator.query('BEGIN');
    try {
      await h.migrator.query('ALTER TABLE audit.events NO FORCE ROW LEVEL SECURITY');
      await h.migrator.query('ALTER TABLE audit.events DISABLE TRIGGER events_insert_guard');
      await h.migrator.query(
        'ALTER TABLE audit.events DROP CONSTRAINT IF EXISTS events_occurred_at_range',
      );
      await h.migrator.query(
        `INSERT INTO audit.events (tenant_id, occurred_at, category, action, outcome, actor_type, actor_id)
         VALUES ($1, 'infinity', 'admin', 'core.tenant.created', 'success', 'person',
                 '01900000-0000-7000-8000-0000000000a1')`,
        [bad],
      );
      await h.migrator.query('ALTER TABLE audit.events ENABLE TRIGGER events_insert_guard');
      await h.migrator.query('ALTER TABLE audit.events FORCE ROW LEVEL SECURITY');
      await h.migrator.query('COMMIT');
    } catch (error) {
      await h.migrator.query('ROLLBACK');
      throw error;
    }
    await writeEvents(h.api, good, 1);

    const result = await seal(h);

    expect(result.status === 'done' && result.quarantined).toBe(1);
    expect(h.alerts).toContainEqual(
      expect.objectContaining({ code: 'event-unencodable', tenantId: bad }),
    );
    expect((await chain(h, good)).map((entry) => entry.seq)).toEqual(['1']);
    expect(await chain(h, bad)).toEqual([]);
  });

  it('halts with an alert when the horizon is below the last sealed one (SEC-5)', async () => {
    const ghost = newTenantId();
    await tamper(
      h.migrator,
      `INSERT INTO audit.sealer_state (tenant_id, last_xid, last_seq, last_seal_no, last_seal_hash,
                                       last_period_end)
       VALUES ('${ghost}', '999999999999', 0, 1, '\\x${'00'.repeat(32)}', now())`,
    );
    try {
      const result = await h.sealer.sealOnce();

      expect(result).toEqual({
        status: 'halted',
        alerts: [expect.objectContaining({ code: 'horizon-moved-backwards' })],
      });
    } finally {
      await tamper(h.migrator, `DELETE FROM audit.sealer_state WHERE tenant_id = '${ghost}'`);
    }
  });

  it('alerts on an event still unsealed after the limit, and records the failed run', async () => {
    const tenant = newTenantId();
    await writeEvents(h.api, tenant, 1);
    const strict = new AuditVerifier(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signatures: createLocalFakeSigner({ environment: 'test' }).verifier,
      anchor: h.anchor,
      unsealedAfterMs: 0,
      alert: (alert) => h.alerts.push(alert),
    });

    const result = await strict.checkUnsealed();

    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'event-unsealed', tenantId: tenant }),
    );
    expect(h.alerts).toContainEqual(
      expect.objectContaining({ code: 'event-unsealed', tenantId: tenant }),
    );
    const { rows } = await h.sealerClients.writerPool.query<{
      result: string;
      first_failure: string;
    }>(
      "SELECT result, first_failure FROM audit.verifications WHERE scope = 'unsealed' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0]).toEqual({ result: 'fail', first_failure: 'event-unsealed' });
    await seal(h);
    expect((await strict.checkUnsealed()).findings).not.toContainEqual(
      expect.objectContaining({ tenantId: tenant }),
    );
  });
  // Last in this suite: it leaves the database behind its anchor on purpose,
  // so every later sealing run here would (correctly) halt.
  it('detects a whole deleted stream, and events no chain covers across streams (AUTO-1, SF-2)', async () => {
    const { tenant } = await sealedStream(2);
    const orphanStream = newTenantId();
    await writeEvents(h.api, orphanStream, 1);
    await seal(h);
    await tamper(
      h.migrator,
      `DELETE FROM audit.chain_entries WHERE tenant_id = '${tenant}';
       DELETE FROM audit.events WHERE tenant_id = '${tenant}';
       DELETE FROM audit.seals WHERE tenant_id = '${tenant}';
       DELETE FROM audit.sealer_state WHERE tenant_id = '${tenant}';
       DELETE FROM audit.chain_entries WHERE tenant_id = '${orphanStream}';
       DELETE FROM audit.seals WHERE tenant_id = '${orphanStream}';
       DELETE FROM audit.sealer_state WHERE tenant_id = '${orphanStream}';`,
    );

    // No unsealed-age grace, so the orphan counts at once.
    const strict = new AuditVerifier(h.sealerClients.writerPool, {
      clusterCode: 'local',
      signatures: h.signatures,
      anchor: h.anchor,
      unsealedAfterMs: 0,
      alert: () => undefined,
    });
    const result = await strict.verifyAll();

    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'anchor-head-missing', tenantId: tenant }),
    );
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'event-not-in-chain', tenantId: orphanStream }),
    );
  });
});
