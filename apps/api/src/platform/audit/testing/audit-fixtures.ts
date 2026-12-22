import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { withTransactionContext, type DatabaseClients } from '../../db/index.js';
import { writeAuditEvent, type AuditEventInput } from '../writer/audit-writer.js';
import type { AuditDetailSchema } from '../writer/detail-schemas.js';

// Test helpers for the audit integration tests. Fake data only.

/** A fresh tenant id per test, so each test owns its own audit stream. */
export function newTenantId(): string {
  return uuidv7At(Date.now());
}

/** A UUIDv7 whose time part is `ms` (RFC 9562 layout). */
export function uuidv7At(ms: number): string {
  const time = Math.trunc(ms).toString(16).padStart(12, '0');
  const random = randomBytes(10).toString('hex');
  const variant = ((Number.parseInt(random.slice(3, 4), 16) & 0x3) | 0x8).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${random.slice(0, 3)}-${variant}${random.slice(4, 7)}-${random.slice(7, 19)}`;
}

export function sampleEvent(
  tenantId: string,
  overrides: Partial<AuditEventInput> = {},
): AuditEventInput {
  return {
    tenantId,
    occurredAt: new Date('2026-12-18T10:00:00Z'),
    category: 'admin',
    action: 'core.tenant.created',
    outcome: 'success',
    actor: { type: 'person', id: '01900000-0000-7000-8000-0000000000a1' },
    correlationId: '01900000-0000-7000-8000-0000000000c1',
    route: '/v1/tenants',
    ...overrides,
  };
}

/** Writes events for one tenant in one transaction as the given (app_api or app_worker) clients. */
export async function writeEvents(
  clients: DatabaseClients,
  tenantId: string,
  count: number,
  overrides: Partial<AuditEventInput> = {},
): Promise<void> {
  await withTransactionContext(
    clients.writer,
    { tenantIds: [tenantId], personId: null, scopeAll: false },
    async (tx) => {
      for (let index = 0; index < count; index += 1) {
        await writeAuditEvent(tx, sampleEvent(tenantId, overrides));
      }
    },
  );
}

/** How long {@link waitForSealableEvents} waits before it fails the test. */
export const SEALABLE_WAIT_TIMEOUT_MS = 30_000;

/**
 * Waits until every audit event committed so far in this database is below
 * the transaction horizon, so that the next sealer run can seal all of them.
 *
 * The sealer seals only events whose `writer_xid` is below
 * `pg_snapshot_xmin(pg_current_snapshot())` (D12). That horizon is
 * cluster-wide: xids are shared by every database of the PostgreSQL server,
 * so any transaction still open anywhere on the shared test container
 * (OpenFGA's `openfga` database, autovacuum's analyze, another spec file's
 * work) holds it back for a moment, and a run made just then correctly
 * seals nothing. Tests that assert what one run seals wait here first; the
 * test fails if the horizon does not pass within the timeout.
 *
 * @param pool - A pool of a role that may read every audit stream (app_audit_sealer).
 */
export async function waitForSealableEvents(
  pool: pg.Pool,
  timeoutMs = SEALABLE_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await pool.query<{ ready: boolean }>(
      `SELECT coalesce(max(writer_xid) < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot()),
                       true) AS ready
         FROM audit.events`,
    );
    if (rows[0]?.ready === true) return;
    if (Date.now() > deadline) {
      throw new Error(`the transaction horizon did not pass the audit events in ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A registered detail schema used as a fixture in scratch databases only. */
export const FIXTURE_DETAIL_SCHEMA: AuditDetailSchema = {
  action: 'fixture.thing.changed',
  schemaVersion: 1,
  allowedKeys: ['thing_id', 'status_code', 'level', 'kind', 'flag'],
  jsonSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['status_code'],
    properties: {
      thing_id: { type: 'string', format: 'uuid' },
      status_code: { type: 'string', format: 'code' },
      level: { type: 'integer' },
      kind: { enum: ['alpha', 'beta'] },
      flag: { type: 'boolean' },
    },
  },
};

export async function registerFixtureDetailSchema(migrator: pg.Client): Promise<void> {
  await migrator.query(
    `INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema,
                                       approved_by, approved_at)
     VALUES ($1, $2, $3, $4, '01900000-0000-7000-8000-0000000000b1', now())
     ON CONFLICT DO NOTHING`,
    [
      FIXTURE_DETAIL_SCHEMA.action,
      FIXTURE_DETAIL_SCHEMA.schemaVersion,
      FIXTURE_DETAIL_SCHEMA.allowedKeys,
      JSON.stringify(FIXTURE_DETAIL_SCHEMA.jsonSchema),
    ],
  );
}

const PROTECTED = ['audit.events', 'audit.chain_entries', 'audit.seals', 'audit.sealer_state'];

/**
 * Simulates an attacker with the table owner's rights (threat model AUD-3):
 * switches off FORCE RLS and the append-only triggers, runs `sql`, then puts
 * both back, all in one transaction. Scratch databases only.
 */
export async function tamper(migrator: pg.Client, sql: string): Promise<void> {
  await migrator.query('BEGIN');
  try {
    for (const table of PROTECTED) {
      await migrator.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    for (const table of ['audit.events', 'audit.chain_entries', 'audit.seals']) {
      await migrator.query(`ALTER TABLE ${table} DISABLE TRIGGER append_only_row`);
    }
    await migrator.query(sql);
    for (const table of ['audit.events', 'audit.chain_entries', 'audit.seals']) {
      await migrator.query(`ALTER TABLE ${table} ENABLE TRIGGER append_only_row`);
    }
    for (const table of PROTECTED) {
      await migrator.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
    await migrator.query('COMMIT');
  } catch (error) {
    await migrator.query('ROLLBACK');
    throw error;
  }
}

/**
 * A SQL bytea literal holding a well-formed key-store envelope (header,
 * nonce, 16+ bytes), for raw inserts in tests. The content is random.
 */
export function envelopeLiteral(): string {
  return `'\\x49564501${randomBytes(12 + 24).toString('hex')}'::bytea`;
}
