import type pg from 'pg';
import {
  checkAuditPartitionRetention,
  checkAuditProtections,
  checkRlsManifest,
  checkPartitionTruncateGuards,
  findChildPartitionGrants,
  findPartitionShortfall,
} from '../db/checks/database-checks.js';
import { RLS_MANIFEST } from '../db/checks/rls-manifest.js';
import { AUDIT_EVENT_FIELDS, FORMAT_VERSION } from './chain/encoding.js';
import type { DatabaseClients } from '../db/index.js';
import { LOGIN_ROLES } from '../db/roles.js';
import { hqGlobalScope } from '../db/testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../db/testing/test-database.js';
import {
  envelopeLiteral,
  FIXTURE_DETAIL_SCHEMA,
  newTenantId,
  registerFixtureDetailSchema,
  sampleEvent,
  uuidv7At,
  writeEvents,
} from './testing/audit-fixtures.js';
import { writeAuditEvent } from './writer/audit-writer.js';
import { AUDIT_DETAIL_SCHEMAS } from './writer/detail-schemas.js';
import { HQ_TENANT_ID, withTransactionContext } from '../db/index.js';

// Stage 1 of the audit seal against real PostgreSQL (database design D12, D8,
// D10; data model 2.17, 2.19.5, 2.19.6; Milestone 0 task 9; threat model
// AUD-1, AUD-2, AUD-5, TOP-7, TOP-8; SEC-07, SEC-08).

const AUDIT_TABLES = [
  'audit.events',
  'audit.chain_entries',
  'audit.seals',
  'audit.sealer_state',
  'audit.verifications',
  'audit.detail_schemas',
];

const UPDATE_COLUMN: Readonly<Record<string, string>> = {
  'audit.verifications': 'scope',
  'audit.detail_schemas': 'action',
};

/** Rejects unless the error (or one of its causes) is a row-level security refusal. */
async function expectRlsViolation(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  expect(messages.join(' | ')).toMatch(/new row violates row-level security policy/);
}

/** Minimal raw insert as the connected role, with the tenant scope set. */
async function rawInsert(
  client: pg.Client,
  tenantId: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const columns = [
    'tenant_id',
    'occurred_at',
    'category',
    'action',
    'outcome',
    'actor_type',
    'actor_id',
  ];
  const values = [
    `'${tenantId}'`,
    'now()',
    "'admin'",
    "'core.tenant.created'",
    "'success'",
    "'person'",
    "'01900000-0000-7000-8000-0000000000a1'",
  ];
  for (const [column, value] of Object.entries(extra)) {
    const at = columns.indexOf(column);
    if (at >= 0) {
      values[at] = value;
    } else {
      columns.push(column);
      values.push(value);
    }
  }
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL app.tenant_ids = '{${tenantId}}'`);
    await client.query(
      `INSERT INTO audit.events (${columns.join(', ')}) VALUES (${values.join(', ')})`,
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function childPartitions(client: pg.Client, parent: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT i.inhrelid::regclass::text AS name FROM pg_inherits i
      WHERE i.inhparent = $1::regclass ORDER BY 1`,
    [parent],
  );
  return rows.map((row) => row.name);
}

describe('audit events are append-only for every role (D8, AUD-1)', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator');
  });

  afterAll(async () => {
    await migrator.end();
  });

  it.each(LOGIN_ROLES)(
    'refuses UPDATE, DELETE and TRUNCATE to %s on every audit table and child partition',
    async (role) => {
      const client = await connect(role);
      try {
        const targets = [
          ...AUDIT_TABLES,
          ...(await childPartitions(migrator, 'audit.events')),
          ...(await childPartitions(migrator, 'audit.chain_entries')),
        ];
        for (const table of targets) {
          const column = UPDATE_COLUMN[table] ?? 'tenant_id';
          // The sealer's own head row (sealer_state) is the one mutable
          // audit table; it may update it, never delete or truncate it.
          const mayUpdate = role === 'app_audit_sealer' && table === 'audit.sealer_state';
          for (const sql of [
            ...(mayUpdate ? [] : [`UPDATE ${table} SET ${column} = ${column}`]),
            `DELETE FROM ${table}`,
            `TRUNCATE ${table}`,
          ]) {
            await expect(client.query(sql), `${role}: ${sql}`).rejects.toThrow(/permission denied/);
          }
        }
      } finally {
        await client.end();
      }
    },
  );

  it('gives no role any grant on a child partition (D3)', async () => {
    expect(await findChildPartitionGrants(migrator, ['audit'])).toEqual([]);
  });
});

describe('audit events: owner, forged columns, scope and personal data (scratch database)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_audit');
    await registerFixtureDetailSchema(migrator);
    api = createTestClients('app_api', 'scratch_audit');
  });

  afterAll(async () => {
    await api.close();
    await migrator.end();
  });

  it('refuses UPDATE and DELETE of an existing event by the owner on its partition', async () => {
    const tenant = newTenantId();
    await writeEvents(api, tenant, 1);
    const part = await partitionOf(migrator, tenant);

    await expect(
      migrator.query(`UPDATE ${part} SET reason_code = 'changed' WHERE tenant_id = $1`, [tenant]),
    ).rejects.toThrow(/append-only/);
    await expect(
      migrator.query(`DELETE FROM ${part} WHERE tenant_id = $1`, [tenant]),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses TRUNCATE of the parent and of every child partition, even to the owner', async () => {
    for (const table of [
      'audit.events',
      'audit.chain_entries',
      ...(await childPartitions(migrator, 'audit.events')),
      ...(await childPartitions(migrator, 'audit.chain_entries')),
    ]) {
      await expect(migrator.query(`TRUNCATE ${table}`), table).rejects.toThrow(/append-only/);
    }
  });

  it('refuses changes to a seal even when the owner lifts FORCE RLS', async () => {
    await migrator.query('BEGIN');
    try {
      await migrator.query('ALTER TABLE audit.seals NO FORCE ROW LEVEL SECURITY');
      await migrator.query(
        `INSERT INTO audit.seals (tenant_id, seal_no, cluster_code, format_version, first_seq,
           last_seq, event_count, xid_from, xid_to, merkle_root, prev_seal_hash, seal_hash,
           signature, kms_key_id, signature_algorithm, period_start, period_end, sealed_at)
         VALUES ($1, 1, 'local', 1, 1, 0, 0, '0', '0', $2, $2, $2, $2, 'k', 'ed25519',
                 now(), now(), now())`,
        [newTenantId(), Buffer.alloc(32)],
      );
      await expect(migrator.query('UPDATE audit.seals SET kms_key_id = $1', ['x'])).rejects.toThrow(
        /append-only/,
      );
    } finally {
      await migrator.query('ROLLBACK');
    }
  });

  it('refuses a writer that names id, writer_xid or recorded_at (column grants, AUD-2)', async () => {
    const client = await connect('app_api', 'scratch_audit');
    try {
      const tenant = newTenantId();
      for (const [column, value] of [
        ['id', `'${uuidv7At(Date.now() - 86_400_000)}'`],
        ['writer_xid', "'1'"],
        ['recorded_at', "now() - interval '1 day'"],
      ] as const) {
        await expect(rawInsert(client, tenant, { [column]: value }), column).rejects.toThrow(
          new RegExp(`permission denied for table events|permission denied for column ${column}`),
        );
      }
      await expect(rawInsert(client, tenant)).resolves.toBeUndefined();
    } finally {
      await client.end();
    }
  });

  it('refuses a forged writer_xid or a back-dated id from a role with wider rights (insert trigger)', async () => {
    const tenant = newTenantId();
    await expect(rawInsert(migrator, tenant, { writer_xid: "'12345'" })).rejects.toThrow(
      /audit\.writer_xid_forged/,
    );
    await expect(
      rawInsert(migrator, tenant, { id: `'${uuidv7At(Date.now() - 60_000)}'` }),
    ).rejects.toThrow(/audit\.event_id_time/);
    await expect(
      rawInsert(migrator, tenant, { recorded_at: "now() - interval '1 hour'" }),
    ).rejects.toThrow(/audit\.recorded_at_forged/);
  });

  it('refuses an id that is not a UUIDv7, such as a version-4 id (insert trigger, SF-1)', async () => {
    // Its time bits read as "now", but it is not a UUIDv7.
    const nowHex = Date.now().toString(16).padStart(12, '0');
    const version4 = `${nowHex.slice(0, 8)}-${nowHex.slice(8, 12)}-4000-8000-000000000001`;

    await expect(rawInsert(migrator, newTenantId(), { id: `'${version4}'` })).rejects.toThrow(
      /audit\.event_id_not_uuidv7/,
    );
  });

  it.each([
    ['infinity', "'infinity'::timestamptz"],
    ['a time before 2000', "'1999-12-31T23:59:59Z'::timestamptz"],
    ['a time after 2200', "'2200-01-02T00:00:00Z'::timestamptz"],
  ])('refuses an occurred_at of %s, which the sealer could not encode', async (_label, value) => {
    const client = await connect('app_api', 'scratch_audit');
    try {
      await expect(rawInsert(client, newTenantId(), { occurred_at: value })).rejects.toThrow(
        /audit\.occurred_at_range/,
      );
    } finally {
      await client.end();
    }
  });

  it('lets app_api write only into the streams of its tenant scope (TEN-01)', async () => {
    const own = newTenantId();
    const other = newTenantId();
    await expectRlsViolation(
      withTransactionContext(
        api.writer,
        { tenantIds: [own], personId: null, scopeAll: false },
        (tx) => writeAuditEvent(tx, sampleEvent(other)),
      ),
    );
    await expectRlsViolation(
      withTransactionContext(api.writer, { tenantIds: [], personId: null, scopeAll: false }, (tx) =>
        writeAuditEvent(tx, sampleEvent(own)),
      ),
    );
    await expect(writeEvents(api, own, 1)).resolves.toBeUndefined();
  });

  it('lets a student write their own events on the HQ stream, as themselves only (data model 2.19.5)', async () => {
    const student = newTenantId();
    const self = { tenantIds: [], personId: student, scopeAll: false };
    const own = sampleEvent(HQ_TENANT_ID, { actor: { type: 'person', id: student } });

    await expect(
      withTransactionContext(api.writer, self, (tx) => writeAuditEvent(tx, own)),
    ).resolves.toBeUndefined();
    // Not as another person, not as a service, and not on another stream.
    await expectRlsViolation(
      withTransactionContext(api.writer, self, (tx) =>
        writeAuditEvent(tx, { ...own, actor: { type: 'person', id: newTenantId() } }),
      ),
    );
    await expectRlsViolation(
      withTransactionContext(api.writer, self, (tx) =>
        writeAuditEvent(tx, { ...own, actor: { type: 'service', id: student } }),
      ),
    );
    await expectRlsViolation(
      withTransactionContext(api.writer, self, (tx) =>
        writeAuditEvent(tx, { ...own, tenantId: newTenantId() }),
      ),
    );
    // Without a person in the context, nothing can be written on the HQ stream.
    await expectRlsViolation(
      withTransactionContext(api.writer, { ...self, personId: null }, (tx) =>
        writeAuditEvent(tx, own),
      ),
    );
  });

  it('lets the HQ pool write to any stream only with scope_all on', async () => {
    const hq = createTestClients('app_api_hq', 'scratch_audit');
    try {
      const tenant = newTenantId();
      await expectRlsViolation(
        withTransactionContext(
          hq.writer,
          { tenantIds: [], personId: null, scopeAll: false },
          (tx) => writeAuditEvent(tx, sampleEvent(tenant)),
        ),
      );
      await expect(
        withTransactionContext(
          hq.writer,
          { tenantIds: [], personId: null, scopeAll: true, globalScope: hqGlobalScope() },
          (tx) => writeAuditEvent(tx, sampleEvent(tenant)),
        ),
      ).resolves.toBeUndefined();
    } finally {
      await hq.close();
    }
  });

  it('never lets a writer read audit events back (insert only)', async () => {
    const client = await connect('app_api', 'scratch_audit');
    try {
      await expect(client.query('SELECT 1 FROM audit.events')).rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
  });

  describe('no raw personal data (D12, AUD-5, TOP-8)', () => {
    let client: pg.Client;
    const details = (json: string): Record<string, string> => ({
      action: `'${FIXTURE_DETAIL_SCHEMA.action}'`,
      details: `convert_to('${json}', 'UTF8')`,
    });

    beforeAll(async () => {
      client = await connect('app_api', 'scratch_audit');
    });

    afterAll(async () => {
      await client.end();
    });

    it('stores registered plain details made of IDs and codes, in canonical form', async () => {
      await expect(
        rawInsert(
          client,
          newTenantId(),
          details(
            '{"flag":true,"kind":"alpha","level":3,"status_code":"active","thing_id":"01900000-0000-7000-8000-0000000000d1"}',
          ),
        ),
      ).resolves.toBeUndefined();
    });

    it('refuses plain details for an action that is not registered', async () => {
      await expect(
        rawInsert(client, newTenantId(), {
          action: "'fixture.unregistered.action'",
          details: `convert_to('{"a":"b"}', 'UTF8')`,
        }),
      ).rejects.toThrow(/audit\.details_unregistered/);
    });

    it.each([
      [
        'an unregistered key holding an email',
        '{"email":"person","status_code":"a"}',
        'details_key_not_registered',
      ],
      [
        'an email-like value under a code key',
        '{"status_code":"person@example.com"}',
        'details_value_invalid',
      ],
      ['a name with spaces', '{"status_code":"Example Seller"}', 'details_value_invalid'],
      ['a nested object', '{"status_code":{"name":"x"}}', 'details_value_invalid'],
      ['a JSON array instead of an object', '["x"]', 'details_not_object'],
      [
        'a non-UUID under a uuid key',
        '{"status_code":"a","thing_id":"Example"}',
        'details_value_invalid',
      ],
      [
        'a fraction under an integer key',
        '{"level":1.5,"status_code":"a"}',
        'details_value_invalid',
      ],
      ['a string under an integer key', '{"level":"1","status_code":"a"}', 'details_value_invalid'],
      ['a value outside the enum', '{"kind":"gamma","status_code":"a"}', 'details_value_invalid'],
      [
        'a string under a boolean key',
        '{"flag":"true","status_code":"a"}',
        'details_value_invalid',
      ],
      ['a missing required key', '{"kind":"alpha"}', 'details_required_missing'],
      ['whitespace (not canonical)', '{"status_code": "a"}', 'details_not_canonical'],
      [
        'keys out of order (not canonical)',
        '{"status_code":"a","kind":"alpha"}',
        'details_not_canonical',
      ],
      [
        'a duplicate key hiding free text (SEC-1)',
        '{"status_code":"Example Seller","status_code":"a"}',
        'details_not_canonical',
      ],
    ])('refuses %s', async (_label, json, code) => {
      await expect(rawInsert(client, newTenantId(), details(json))).rejects.toThrow(
        `audit.${code}`,
      );
    });

    it('never echoes a key or a value in the refusal message', async () => {
      await expect(
        rawInsert(client, newTenantId(), details('{"person_email":"x","status_code":"a"}')),
      ).rejects.toThrow(/^audit\.details_key_not_registered: a details key is not registered$/);
    });

    it.each([
      ['a reason code with free text', { reason_code: "'Example Seller called'" }],
      ['a route with a raw query string', { route: "'/v1/tenants?email=x@example.com'" }],
      ['a source IP without its key id', { src_ip_enc: envelopeLiteral() }],
      [
        'a plaintext JSON detail posing as encrypted (AUTO-2)',
        {
          details_dek_id: "'dek:example'",
          details: `convert_to('{"name":"Example Seller","note":"padding to 32 bytes"}', 'UTF8')`,
        },
      ],
      [
        'a plaintext source IP with a context key',
        { context_key_id: "'ctx:2026-12'", src_ip_enc: "convert_to('203.0.113.7', 'UTF8')" },
      ],
      [
        'a details key id without the dek: prefix',
        { details_dek_id: "'person-key:example'", details: envelopeLiteral() },
      ],
      [
        'a context key id without the ctx: prefix',
        { context_key_id: "'security-context:2026-12'", src_ip_enc: envelopeLiteral() },
      ],
    ])('refuses %s (column checks)', async (_label, extra) => {
      await expect(rawInsert(client, newTenantId(), extra)).rejects.toThrow(
        /violates check constraint/,
      );
    });

    it('stores encrypted details and source context only as key-store envelopes', async () => {
      await expect(
        rawInsert(client, newTenantId(), {
          details_dek_id: "'dek:example'",
          details: envelopeLiteral(),
          context_key_id: "'ctx:2026-12'",
          src_ip_enc: envelopeLiteral(),
          user_agent_enc: envelopeLiteral(),
        }),
      ).resolves.toBeUndefined();
    });
  });

  it('never makes concurrent writers of one stream wait on each other (no lock in the write path)', async () => {
    const tenant = newTenantId();
    const first = await connect('app_api', 'scratch_audit');
    const second = await connect('app_api', 'scratch_audit');
    try {
      await first.query('BEGIN');
      await first.query(`SET LOCAL app.tenant_ids = '{${tenant}}'`);
      await first.query(
        `INSERT INTO audit.events (tenant_id, occurred_at, category, action, outcome, actor_type, actor_id)
         VALUES ($1, now(), 'admin', 'core.tenant.created', 'success', 'person',
                 '01900000-0000-7000-8000-0000000000a1')`,
        [tenant],
      );

      // The second writer must not wait at all while the first is open.
      await second.query('BEGIN');
      await second.query("SET LOCAL lock_timeout = '200ms'");
      await second.query(`SET LOCAL app.tenant_ids = '{${tenant}}'`);
      await second.query(
        `INSERT INTO audit.events (tenant_id, occurred_at, category, action, outcome, actor_type, actor_id)
         VALUES ($1, now(), 'admin', 'core.tenant.created', 'success', 'person',
                 '01900000-0000-7000-8000-0000000000a2')`,
        [tenant],
      );
      await expect(second.query('COMMIT')).resolves.toBeDefined();

      const { rows } = await migrator.query<{ waiting: string }>(
        'SELECT count(*)::text AS waiting FROM pg_locks WHERE NOT granted',
      );
      expect(rows[0]?.waiting).toBe('0');
      await first.query('COMMIT');
    } finally {
      await first.end();
      await second.end();
    }
  });

  it('keeps the code registry of detail schemas equal to the migrated table', async () => {
    const shared = await connect('app_migrator');
    try {
      const { rows } = await shared.query<{ action: string; schema_version: string }>(
        // Byte order, like the JavaScript sort below: the database collation
        // would sort `status_changed` before `status_change_rejected` (task 15).
        'SELECT action, schema_version::text FROM audit.detail_schemas ORDER BY action COLLATE "C", schema_version',
      );
      expect(rows.map((row) => `${row.action}@${row.schema_version}`)).toEqual(
        AUDIT_DETAIL_SCHEMAS.map((schema) => `${schema.action}@${schema.schemaVersion}`).sort(),
      );
    } finally {
      await shared.end();
    }
  });
});

describe('audit table shape and reads (SEC-4, SF-6)', () => {
  it('keeps audit.events columns, order and types equal to hash format v1', async () => {
    const migrator = await connect('app_migrator');
    try {
      const { rows } = await migrator.query<{ name: string; type: string }>(
        `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_catalog.pg_attribute a
          WHERE a.attrelid = 'audit.events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
      );
      const TYPES: Record<string, string> = {
        uuid: 'uuid',
        text: 'text',
        int: 'bigint',
        micros: 'timestamp with time zone',
        xid: 'xid8',
        bytes: 'bytea',
      };

      // A new or changed column must raise FORMAT_VERSION and teach the
      // verifier both formats; this test then needs the new field list.
      expect(FORMAT_VERSION).toBe(1);
      expect(rows).toEqual(
        AUDIT_EVENT_FIELDS.map((field) => ({ name: field.name, type: TYPES[field.type] })),
      );
    } finally {
      await migrator.end();
    }
  });

  it('gives the audit reader no verification results: all-tenant scope exists only on the HQ pool', async () => {
    const sealer = await connect('app_audit_sealer', 'scratch_audit');
    const reader = await connect('app_audit_reader', 'scratch_audit');
    try {
      await sealer.query(
        `INSERT INTO audit.verifications (cluster_code, scope, started_at, finished_at, result,
                                          streams_checked, events_checked, failure_count, details)
         VALUES ('local', 'full', now(), now(), 'pass', 0, 0, 0, '[]')`,
      );
      const count = async (setting: string): Promise<number> => {
        await reader.query('BEGIN');
        await reader.query(setting);
        const { rows } = await reader.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM audit.verifications',
        );
        await reader.query('ROLLBACK');
        return Number(rows[0]?.n);
      };

      // app.scope_all() is true only in an app_api_hq session (task 8), so
      // the audit reader reads no verification results, with any context.
      expect(await count(`SET LOCAL app.tenant_ids = '{${newTenantId()}}'`)).toBe(0);
      expect(await count("SET LOCAL app.scope_all = 'on'")).toBe(0);
      const { rows: written } = await sealer.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM audit.verifications',
      );
      expect(Number(written[0]?.n)).toBeGreaterThan(0);
      await expect(
        reader.query(
          `INSERT INTO audit.verifications (cluster_code, scope, started_at, finished_at, result,
                                            streams_checked, events_checked, failure_count, details)
           VALUES ('local', 'full', now(), now(), 'pass', 0, 0, 0, '[]')`,
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await sealer.end();
      await reader.end();
    }
  });

  it('finds every audit trigger enabled and FORCE RLS on every audit table', async () => {
    const migrator = await connect('app_migrator');
    try {
      expect(await checkAuditProtections(migrator)).toEqual([]);
    } finally {
      await migrator.end();
    }
  });

  it('fails a disabled audit trigger, on the parent or on one partition, and a table without FORCE', async () => {
    const scratch = await connect('app_migrator', 'scratch_audit');
    const [partition] = await childPartitions(scratch, 'audit.events');
    try {
      await scratch.query('ALTER TABLE audit.seals DISABLE TRIGGER append_only_row');
      // Replica-only: never fires in normal sessions, so it counts as off.
      await scratch.query('ALTER TABLE audit.verifications ENABLE REPLICA TRIGGER append_only_row');
      await scratch.query('ALTER TABLE audit.chain_entries DISABLE TRIGGER append_only_truncate');
      await scratch.query(`ALTER TABLE ${partition} DISABLE TRIGGER events_insert_guard`);
      await scratch.query('ALTER TABLE audit.verifications NO FORCE ROW LEVEL SECURITY');

      const findings = await checkAuditProtections(scratch);

      expect(findings.map((finding) => `${finding.check} ${finding.subject}`)).toEqual(
        expect.arrayContaining([
          'audit-rls audit.verifications',
          'audit-trigger audit.verifications',
          'audit-trigger audit.chain_entries',
          'audit-trigger audit.seals',
          `audit-trigger ${partition}`,
        ]),
      );
    } finally {
      await scratch.query('ALTER TABLE audit.seals ENABLE TRIGGER append_only_row');
      await scratch.query('ALTER TABLE audit.verifications ENABLE TRIGGER append_only_row');
      await scratch.query('ALTER TABLE audit.chain_entries ENABLE TRIGGER append_only_truncate');
      await scratch.query(`ALTER TABLE ${partition} ENABLE TRIGGER events_insert_guard`);
      await scratch.query('ALTER TABLE audit.verifications FORCE ROW LEVEL SECURITY');
    }
    expect(await checkAuditProtections(scratch)).toEqual([]);
    await scratch.end();
  });

  it('allows owner policies only where the manifest lists them in ownerPolicies', async () => {
    const migrator = await connect('app_migrator');
    try {
      const without = RLS_MANIFEST.map((entry) =>
        entry.table === 'audit.detail_schemas'
          ? { ...entry, ownerPolicies: ['SELECT' as const] }
          : entry,
      );

      expect(await checkRlsManifest(migrator)).toEqual([]);
      expect(await checkRlsManifest(migrator, without)).toEqual([
        expect.objectContaining({
          check: 'policy-not-in-manifest',
          subject: 'audit.detail_schemas',
          message: expect.stringContaining('detail_schemas_insert_owner'),
        }),
      ]);
    } finally {
      await migrator.end();
    }
  });

  it('fails the retention check when pg_partman retention is set on an audit partition set', async () => {
    const scratch = await connect('app_migrator', 'scratch_audit');
    try {
      expect(await checkAuditPartitionRetention(scratch)).toEqual([]);
      await scratch.query(
        "UPDATE partman.part_config SET retention = '1 month' WHERE parent_table = 'audit.events'",
      );

      expect(await checkAuditPartitionRetention(scratch)).toEqual([
        expect.objectContaining({ check: 'audit-partition-retention', subject: 'audit.events' }),
      ]);
    } finally {
      await scratch.query(
        "UPDATE partman.part_config SET retention = NULL WHERE parent_table = 'audit.events'",
      );
      await scratch.end();
    }
  });
});

describe('audit partitions (D10)', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator');
  });

  afterAll(async () => {
    await migrator.end();
  });

  it('creates at least 4 monthly partitions ahead for events and chain entries', async () => {
    const now = Date.now();
    for (const parent of ['audit.events', 'audit.chain_entries']) {
      const { rows } = await migrator.query<{ bound: string }>(
        `SELECT pg_get_expr(c.relpartbound, c.oid) AS bound
           FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = $1::regclass`,
        [parent],
      );
      const starts = rows.map((row) =>
        Number.parseInt(
          /FROM \('([0-9a-f-]+)'\)/.exec(row.bound)![1]!.replace(/-/g, '').slice(0, 12),
          16,
        ),
      );
      expect(starts.filter((start) => start > now).length, parent).toBeGreaterThanOrEqual(4);
    }
    expect(await findPartitionShortfall(migrator)).toEqual([]);
  });

  it('alerts when 2 or fewer partitions are left ahead', async () => {
    const inFiveMonths = new Date(Date.now() + 150 * 86_400_000);
    // The audit sets only: the daily core.outbox set is short too by then.
    const findings = await findPartitionShortfall(migrator, {
      now: inFiveMonths,
      schemas: ['audit'],
    });

    expect(findings.map((finding) => finding.subject).sort()).toEqual([
      'audit.chain_entries',
      'audit.events',
    ]);
  });

  it('guards every child partition against TRUNCATE', async () => {
    expect(await checkPartitionTruncateGuards(migrator)).toEqual([]);
  });

  it('guards a new partition after maintenance, and the check catches one without a guard', async () => {
    const scratch = await connect('app_migrator', 'scratch_audit');
    try {
      const { rows: bounds } = await scratch.query<{ from: string; to: string }>(
        `SELECT partman.uuid7_time_encoder('2100-01-01T00:00:00Z'::timestamptz)::text AS from,
                partman.uuid7_time_encoder('2100-02-01T00:00:00Z'::timestamptz)::text AS to`,
      );
      const { from, to } = bounds[0]!;
      await scratch.query(
        `CREATE TABLE audit.events_fixture_2100 PARTITION OF audit.events FOR VALUES FROM ('${from}') TO ('${to}')`,
      );
      expect(await checkPartitionTruncateGuards(scratch)).toEqual([
        expect.objectContaining({ subject: 'audit.events_fixture_2100' }),
      ]);

      const { rows } = await scratch.query<{ added: number }>(
        'SELECT audit.maintain_partitions() AS added',
      );
      expect(rows[0]?.added).toBeGreaterThanOrEqual(1);
      expect(await checkPartitionTruncateGuards(scratch)).toEqual([]);
      await expect(scratch.query('TRUNCATE audit.events_fixture_2100')).rejects.toThrow(
        /append-only/,
      );
    } finally {
      await scratch.query('DROP TABLE IF EXISTS audit.events_fixture_2100');
      await scratch.end();
    }
  });
});

async function partitionOf(migrator: pg.Client, tenantId: string): Promise<string> {
  // The owner is bound by FORCE RLS on the parent, so find the partition by
  // the id range instead of reading the row.
  const parts = await childPartitions(migrator, 'audit.events');
  for (const part of parts) {
    const { rows } = await migrator.query(`SELECT 1 FROM ${part} WHERE tenant_id = $1`, [tenantId]);
    if (rows.length > 0) return part;
  }
  throw new Error('event partition not found');
}
