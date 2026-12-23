import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { checkRlsManifest, runDatabaseChecks } from '../checks/database-checks.js';
import { RLS_MANIFEST, type ManifestTable } from '../checks/rls-manifest.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import { checkMigrationSafety } from '../migrations/migration-safety.js';
import { checkCrossTenantIsolation } from '../testing/cross-tenant-kit.js';
import { hqContext, renderTenantTableTemplate, scopeContext } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// The tenant-owned table template, db/templates/tenant-owned-table.sql
// (database design D1, D3; Milestone 0 task 8): PRIMARY KEY (tenant_id, id),
// the composite tenant foreign key, the per-command policy template with
// (SELECT ...) wrappers and TO roles, and the app_api_hq write policies.
// The template is rendered into a real migration-shaped file and must pass
// the migration-safety rules, the database checks and the cross-tenant kit.

const DB = 'scratch_template';
const TENANT_A = '01900000-0000-7000-8000-00000000000a';
const TENANT_B = '01900000-0000-7000-8000-00000000000b';

const BOTH_ROLES = <T>(value: T) => ({ app_api: value, app_api_hq: value });

// Column-level UPDATE only: tenant_id and id are never updatable (SEC-2).
const ENTRIES: ManifestTable[] = [
  {
    table: 'integrations.rooms',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: BOTH_ROLES(['SELECT', 'INSERT'] as const),
    columnGrants: BOTH_ROLES({
      name: ['UPDATE'] as const,
      row_version: ['UPDATE'] as const,
      updated_at: ['UPDATE'] as const,
    }),
  },
  {
    table: 'integrations.room_notes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: BOTH_ROLES(['SELECT', 'INSERT'] as const),
    columnGrants: BOTH_ROLES({ note: ['UPDATE'] as const }),
  },
];

describe('tenant-owned table template (D1, D3)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let template: string;
  const rooms: Record<string, string> = {};

  beforeAll(async () => {
    template = await renderTenantTableTemplate('integrations', 'rooms', 'room_notes');
    migrator = await connect('app_migrator', DB);
    // Like the real database (docker/postgres/init): no PUBLIC TEMPORARY.
    await migrator.query(`REVOKE TEMPORARY ON DATABASE ${DB} FROM PUBLIC`);
    await migrator.query('CREATE SCHEMA integrations');
    await migrator.query('GRANT USAGE ON SCHEMA integrations TO app_api, app_api_hq');
    await migrator.query(template);
    api = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
    for (const tenant of [TENANT_A, TENANT_B]) {
      rooms[tenant] = await withTransactionContext(
        api.writer,
        scopeContext([tenant]),
        async (tx) => {
          const room = await tx.execute<{ id: string }>(
            sql`INSERT INTO integrations.rooms (tenant_id, name) VALUES (${tenant}::uuid, 'Room 1') RETURNING id`,
          );
          const id = room.rows[0]!.id;
          await tx.execute(
            sql`INSERT INTO integrations.room_notes (tenant_id, parent_id, note)
              VALUES (${tenant}::uuid, ${id}::uuid, 'Example note')`,
          );
          return id;
        },
      );
    }
  });

  afterAll(async () => {
    await api.close();
    await hq.close();
    await migrator.end();
  });

  it('passes every migration-safety rule as a pre-deploy migration', () => {
    expect(
      checkMigrationSafety({
        relativePath: 'integrations/20270101000000_rooms.pre.sql',
        phase: 'pre',
        transactional: true,
        sql: template,
      }),
    ).toEqual([]);
  });

  it('passes the database checks with its manifest entries (kind T)', async () => {
    expect(await runDatabaseChecks(migrator, { manifest: [...RLS_MANIFEST, ...ENTRIES] })).toEqual(
      [],
    );
  });

  it('fails the manifest check when the new tables are not listed', async () => {
    const missing = (await checkRlsManifest(migrator, RLS_MANIFEST)).filter(
      (finding) => finding.check === 'manifest-missing',
    );
    expect(missing.map((finding) => finding.subject).sort()).toEqual([
      'integrations.room_notes',
      'integrations.rooms',
    ]);
  });

  it.each(['integrations.rooms', 'integrations.room_notes'])(
    'keeps %s isolated between two tenants for every login role',
    async (table) => {
      expect(
        await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: TENANT_A,
          other: TENANT_B,
          readers: ['app_api'],
          updateColumn: table === 'integrations.rooms' ? 'name' : 'note',
          ...(table === 'integrations.rooms'
            ? {
                insertProbe: (tenant: string) =>
                  sql`INSERT INTO integrations.rooms (tenant_id, name) VALUES (${tenant}::uuid, 'Planted')`,
              }
            : {}),
        }),
      ).toEqual([]);
    },
  );

  it("refuses a child that points at another tenant's parent (composite foreign key)", async () => {
    // HQ can write any tenant's rows, so only the key stops the bad pointer.
    const attempt = withTransactionContext(hq.writer, hqContext(), async (tx) =>
      tx.execute(
        sql`INSERT INTO integrations.room_notes (tenant_id, parent_id, note)
            VALUES (${TENANT_A}::uuid, ${rooms[TENANT_B]!}::uuid, 'Cross-tenant pointer')`,
      ),
    );
    await expect(attempt).rejects.toMatchObject({ cause: { code: '23503' } });
  });

  it('lets app_api_hq write any tenant only with all-tenant scope', async () => {
    const withScope = await withTransactionContext(hq.writer, hqContext(), async (tx) => {
      await tx.execute(
        sql`INSERT INTO integrations.rooms (tenant_id, name) VALUES (${TENANT_B}::uuid, 'HQ room')`,
      );
      return (
        await tx.execute<Record<string, unknown>>(sql`UPDATE integrations.rooms SET name = name`)
      ).rowCount;
    });
    expect(withScope).toBeGreaterThanOrEqual(3);

    const without = withTransactionContext(hq.writer, scopeContext([TENANT_B]), async (tx) =>
      tx.execute(
        sql`INSERT INTO integrations.rooms (tenant_id, name) VALUES (${TENANT_B}::uuid, 'No scope')`,
      ),
    );
    await expect(without).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('refuses to move a row between two tenants that are both in scope (SEC-2)', async () => {
    const move = withTransactionContext(
      api.writer,
      scopeContext([TENANT_A, TENANT_B]),
      async (tx) =>
        tx.execute(
          sql`UPDATE integrations.rooms SET tenant_id = ${TENANT_B}::uuid WHERE tenant_id = ${TENANT_A}::uuid`,
        ),
    );
    await expect(move).rejects.toMatchObject({ cause: { code: '42501' } });
    const rekey = withTransactionContext(hq.writer, hqContext(), async (tx) =>
      tx.execute(sql`UPDATE integrations.room_notes SET id = app.uuidv7()`),
    );
    await expect(rekey).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('refuses a tenant_id or id change even for a role with full UPDATE rights (trigger, SEC-2)', async () => {
    // The owner has every right; with FORCE lifted in this scratch database
    // only the trigger stands in the way.
    await migrator.query('ALTER TABLE integrations.rooms NO FORCE ROW LEVEL SECURITY');
    try {
      await expect(
        migrator.query(
          `UPDATE integrations.rooms SET tenant_id = '${TENANT_B}' WHERE tenant_id = '${TENANT_A}'`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        migrator.query(
          `UPDATE integrations.rooms SET id = app.uuidv7() WHERE tenant_id = '${TENANT_A}'`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        migrator.query(`UPDATE integrations.rooms SET name = name WHERE tenant_id = '${TENANT_A}'`),
      ).resolves.toBeDefined();
    } finally {
      await migrator.query('ALTER TABLE integrations.rooms FORCE ROW LEVEL SECURITY');
    }
  });

  it('refuses a row for a tenant outside the scope, and a move to another tenant', async () => {
    const insert = withTransactionContext(api.writer, scopeContext([TENANT_A]), async (tx) =>
      tx.execute(
        sql`INSERT INTO integrations.rooms (tenant_id, name) VALUES (${TENANT_B}::uuid, 'Wrong tenant')`,
      ),
    );
    await expect(insert).rejects.toMatchObject({ cause: { code: '42501' } });

    const move = withTransactionContext(api.writer, scopeContext([TENANT_A]), async (tx) =>
      tx.execute(sql`UPDATE integrations.rooms SET tenant_id = ${TENANT_B}::uuid`),
    );
    await expect(move).rejects.toMatchObject({ cause: { code: '42501' } });
  });
});
