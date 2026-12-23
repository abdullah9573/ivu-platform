import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { runDatabaseChecks } from '../checks/database-checks.js';
import { RLS_MANIFEST, type ManifestTable } from '../checks/rls-manifest.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import { checkMigrationSafety } from '../migrations/migration-safety.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
  renderStudentTableTemplate,
} from '../testing/academic-fixtures.js';
import { checkStudentScopeIsolation } from '../testing/cross-tenant-kit.js';
import { hqContext, scopeContext } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// The student-keyed table template, db/templates/student-keyed-table.sql
// (database design D4, DM-6; Milestone 1 task 8): the academic policy chosen
// after the Q-10 load test, for kind S and kind M tables. The rendered
// template must pass the migration-safety rules, the database checks and
// the student-scope mode of the cross-tenant kit for every login role.

const DB = 'scratch_student_template';
const FRANCHISE_A = fixtureTenantId(0xa);
const FRANCHISE_B = fixtureTenantId(0xb);
const LINKED = fixtureStudentId(1); // at franchise A now
const AT_B = fixtureStudentId(2); // at franchise B now
const MOVED = fixtureStudentId(3); // at A last year, at B now (DM-6)
const FUTURE = fixtureStudentId(4); // linked to A from next year

const BOTH_ROLES = <T>(value: T) => ({ app_api: value, app_api_hq: value });

const ENTRIES: ManifestTable[] = [
  // The fixture link table, as the sis module will list it.
  {
    table: 'sis.student_tenant_links',
    kind: 'S',
    scopeColumns: ['student_id', 'tenant_id'],
    grants: BOTH_ROLES(['SELECT'] as const),
  },
  {
    table: 'integrations.attempts',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: BOTH_ROLES(['SELECT'] as const),
  },
  {
    table: 'integrations.agent_runs',
    kind: 'M',
    scopeColumns: ['tenant_id', 'student_id'],
    grants: BOTH_ROLES(['SELECT'] as const),
  },
];

describe('student-keyed table template (D4, DM-6)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let template: string;

  beforeAll(async () => {
    template = await renderStudentTableTemplate('integrations', 'attempts', 'agent_runs');
    migrator = await connect('app_migrator', DB);
    // Like the real database (docker/postgres/init): no PUBLIC TEMPORARY.
    await migrator.query(`REVOKE TEMPORARY ON DATABASE ${DB} FROM PUBLIC`);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    await migrator.query('CREATE SCHEMA integrations');
    await migrator.query('GRANT USAGE ON SCHEMA integrations TO app_api, app_api_hq');
    await migrator.query(template);
    // Fixture rows as the owner, with FORCE lifted for the load only (app
    // roles have no write grant on these tables, 02 D4).
    await migrator.query(`
      ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
      INSERT INTO sis.student_tenant_links VALUES
        ('${LINKED}', '${FRANCHISE_A}', '2026-01-01', NULL),
        ('${AT_B}', '${FRANCHISE_B}', '2026-01-01', NULL),
        ('${MOVED}', '${FRANCHISE_A}', '2025-01-01', '2025-12-31'),
        ('${MOVED}', '${FRANCHISE_B}', '2026-01-01', NULL),
        ('${FUTURE}', '${FRANCHISE_A}', now() + interval '1 year', NULL);
      ALTER TABLE integrations.attempts NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE integrations.agent_runs NO FORCE ROW LEVEL SECURITY;
      INSERT INTO integrations.attempts (student_id, delivering_tenant_id, status)
      SELECT s, '${FRANCHISE_A}', 'submitted'
        FROM unnest(ARRAY['${LINKED}', '${AT_B}', '${MOVED}', '${FUTURE}']::uuid[]) s;
      INSERT INTO integrations.agent_runs (tenant_id, student_id, purpose)
      SELECT '${FRANCHISE_A}', s, 'tutoring'
        FROM unnest(ARRAY['${LINKED}', '${AT_B}', '${MOVED}', '${FUTURE}']::uuid[]) s;
      INSERT INTO integrations.agent_runs (tenant_id, student_id, purpose) VALUES
        ('${FRANCHISE_A}', NULL, 'staff'), ('${FRANCHISE_B}', NULL, 'staff');
      ALTER TABLE integrations.attempts FORCE ROW LEVEL SECURITY;
      ALTER TABLE integrations.agent_runs FORCE ROW LEVEL SECURITY;
      ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
    `);
    api = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
  });

  afterAll(async () => {
    await api.close();
    await hq.close();
    await migrator.end();
  });

  it('passes every migration-safety rule as a pre-deploy migration', () => {
    expect(
      checkMigrationSafety({
        relativePath: 'integrations/20270101000000_attempts.pre.sql',
        phase: 'pre',
        transactional: true,
        sql: template,
      }),
    ).toEqual([]);
  });

  it('passes the database checks with its manifest entries (kinds S and M)', async () => {
    expect(await runDatabaseChecks(migrator, { manifest: [...RLS_MANIFEST, ...ENTRIES] })).toEqual(
      [],
    );
  });

  it.each([
    ['integrations.attempts', undefined],
    ['integrations.agent_runs', 'tenant_id'],
  ] as const)('keeps %s inside the academic scope for every login role', async (table, tenant) => {
    expect(
      await checkStudentScopeIsolation({
        database: DB,
        table,
        ...(tenant === undefined ? {} : { tenantColumn: tenant }),
        franchise: {
          tenantIds: [FRANCHISE_A],
          linked: LINKED,
          unlinked: [AT_B, MOVED, FUTURE],
          ...(tenant === undefined ? {} : { otherTenant: FRANCHISE_B }),
        },
        self: { student: LINKED, other: AT_B },
        readers: ['app_api'],
        updateColumn: table === 'integrations.attempts' ? 'status' : 'purpose',
        updateValue: sql`'planted'`,
        insertProbe: (student) =>
          table === 'integrations.attempts'
            ? sql`INSERT INTO integrations.attempts (student_id, delivering_tenant_id, status)
                  VALUES (${student}::uuid, ${FRANCHISE_A}::uuid, 'planted')`
            : sql`INSERT INTO integrations.agent_runs (tenant_id, student_id, purpose)
                  VALUES (${FRANCHISE_A}::uuid, ${student}::uuid, 'planted')`,
        ...(tenant === undefined
          ? {}
          : {
              insertTenantProbe: (other: string) =>
                sql`INSERT INTO integrations.agent_runs (tenant_id, student_id, purpose)
                    VALUES (${other}::uuid, NULL, 'planted')`,
            }),
      }),
    ).toEqual([]);
  });

  it('never grants a row with a student on tenant_id alone (kind M, DM-6)', async () => {
    // Franchise A delivered rows for every fixture student, yet sees only
    // its currently linked student and its own staff row.
    const rows = await withTransactionContext(api.writer, scopeContext([FRANCHISE_A]), async (tx) =>
      (
        await tx.execute<{ student: string | null }>(
          sql`SELECT student_id::text AS student FROM integrations.agent_runs ORDER BY student_id`,
        )
      ).rows.map((row) => row.student),
    );
    expect(rows).toEqual([LINKED, null]);
  });

  it('gives app_api_hq every row only with all-tenant scope', async () => {
    const count = (context: Parameters<typeof withTransactionContext>[1]) =>
      withTransactionContext(
        hq.writer,
        context,
        async (tx) =>
          (
            await tx.execute<{ n: number }>(
              sql`SELECT count(*)::int AS n FROM integrations.attempts`,
            )
          ).rows[0]?.n,
      );
    expect(await count(hqContext())).toBe(4);
    expect(await count(scopeContext([FRANCHISE_A]))).toBe(0);
  });
});
