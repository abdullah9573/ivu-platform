import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
  renderStudentTableTemplate,
} from '../testing/academic-fixtures.js';
import {
  checkCrossTenantIsolation,
  checkStudentScopeIsolation,
} from '../testing/cross-tenant-kit.js';
import { hqContext, scopeContext } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// The academic RLS policy (database design D4; threat model PG-11) on
// the migrated sis.student_tenant_links (task 28), loaded by hand, and a
// fixture assessment.attempts that exists only in this scratch database
// until its module is built. Milestone 0
// task 8 prototyped the first D4 form, an IN (subquery) over
// app.scope_students, and found a full scan of attempts
// (apps/api/db/explain/academic-rls-prototype.md). After the Q-10 load test
// (Milestone 1 task 8, academic-rls.load.spec.ts) the policy is the D4
// fallback from db/templates/student-keyed-table.sql: the in-scope students
// as an array built once per statement, used as an index condition. These
// tests keep that plan shape and the wall itself in the normal suite.

const DB = 'scratch_academic';
const TENANTS = 200;
const STUDENTS = 20_000;
const ATTEMPTS_PER_STUDENT = 3;

const tenantId = fixtureTenantId;
const studentId = fixtureStudentId;

const FIXTURE_SQL = `
  ${STUDENT_SCOPE_FIXTURE_SQL}
  CREATE SCHEMA assessment;
  GRANT USAGE ON SCHEMA assessment TO app_api, app_api_hq;
  __TEMPLATE__
  -- The owner loads the rows with FORCE lifted; app roles only read (02 D4).
  ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE assessment.attempts NO FORCE ROW LEVEL SECURITY;
  -- Students: student k studies at tenant (k % ${TENANTS}) + 1; the first
  -- 1,000 also had an older link, closed last year, at the next tenant.
  INSERT INTO sis.student_tenant_links
  SELECT ('01910000-0000-7000-8000-' || lpad(to_hex(k), 12, '0'))::uuid,
         ('01900000-0000-7000-8000-' || lpad(to_hex((k % ${TENANTS}) + 1), 12, '0'))::uuid,
         timestamptz '2026-01-01', NULL
    FROM generate_series(1, ${STUDENTS}) k;
  INSERT INTO sis.student_tenant_links
  SELECT ('01910000-0000-7000-8000-' || lpad(to_hex(k), 12, '0'))::uuid,
         ('01900000-0000-7000-8000-' || lpad(to_hex(((k + 1) % ${TENANTS}) + 1), 12, '0'))::uuid,
         timestamptz '2025-01-01', timestamptz '2025-12-31'
    FROM generate_series(1, 1000) k;
  INSERT INTO assessment.attempts (student_id, delivering_tenant_id, status)
  SELECT ('01910000-0000-7000-8000-' || lpad(to_hex(k), 12, '0'))::uuid,
         ('01900000-0000-7000-8000-' || lpad(to_hex((k % ${TENANTS}) + 1), 12, '0'))::uuid,
         'submitted'
    FROM generate_series(1, ${ATTEMPTS_PER_STUDENT}) a, generate_series(1, ${STUDENTS}) k;
  ALTER TABLE assessment.attempts FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
  ANALYZE sis.student_tenant_links;
  ANALYZE assessment.attempts;
`;

describe('academic RLS policy (D4, DB-9)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  let hq: DatabaseClients;

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    const template = await renderStudentTableTemplate('assessment', 'attempts', 'agent_runs');
    await migrator.query(FIXTURE_SQL.replace('__TEMPLATE__', template));
    api = createTestClients('app_api', DB);
    hq = createTestClients('app_api_hq', DB);
  }, 300_000);

  afterAll(async () => {
    await api.close();
    await hq.close();
    await migrator.end();
  });

  async function explain(context: Parameters<typeof scopeContext>[0] | 'hq', query: string) {
    const clients = context === 'hq' ? hq : api;
    const ctx = context === 'hq' ? hqContext() : scopeContext(context);
    return withTransactionContext(clients.writer, ctx, async (tx) => {
      const result = await tx.execute<{ 'QUERY PLAN': string }>(
        sql.raw(`EXPLAIN (COSTS OFF) ${query}`),
      );
      return result.rows.map((row) => row['QUERY PLAN']).join('\n');
    });
  }

  it("shows a franchise only its currently linked students' attempts (TEN-01, DM-6)", async () => {
    const tenant = tenantId(1);
    const counts = await withTransactionContext(
      api.writer,
      scopeContext([tenant]),
      async (tx) =>
        (
          await tx.execute<{ attempts: number; students: number }>(
            sql`SELECT count(*)::int AS attempts, count(DISTINCT student_id)::int AS students
                FROM assessment.attempts`,
          )
        ).rows[0],
    );
    // Students k with k % 200 = 0 belong to tenant 1: 100 students. The
    // closed links from last year (students 200, 400, ... at tenant 2's
    // neighbour) give no access (DM-6).
    expect(counts).toEqual({
      students: STUDENTS / TENANTS,
      attempts: (STUDENTS / TENANTS) * ATTEMPTS_PER_STUDENT,
    });
  });

  it('gives a student their own attempts through self scope, and nothing else', async () => {
    const me = studentId(7);
    const rows = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: me, scopeAll: false },
      async (tx) =>
        (
          await tx.execute<{ student_id: string }>(
            sql`SELECT DISTINCT student_id FROM assessment.attempts`,
          )
        ).rows,
    );
    expect(rows).toEqual([{ student_id: me }]);
  });

  it("keeps one franchise from another franchise's student links (cross-tenant kit)", async () => {
    expect(
      await checkCrossTenantIsolation({
        database: DB,
        table: 'sis.student_tenant_links',
        tenantColumn: 'tenant_id',
        own: tenantId(1),
        other: tenantId(2),
        roles: ['app_api', 'app_api_hq', 'app_worker'],
        readers: ['app_api'],
        updateColumn: 'valid_to',
      }),
    ).toEqual([]);
  });

  it('keeps attempts inside app.scope_students for every login role (student-scope kit)', async () => {
    // Tenant 2: student 1 studies there now; student 200 had a link there
    // that closed last year (DM-6); student 2 studies at tenant 3.
    expect(
      await checkStudentScopeIsolation({
        database: DB,
        table: 'assessment.attempts',
        franchise: {
          tenantIds: [tenantId(2)],
          linked: studentId(1),
          unlinked: [studentId(200), studentId(2)],
        },
        self: { student: studentId(7), other: studentId(8) },
        readers: ['app_api'],
        updateColumn: 'status',
        updateValue: sql`'voided'`,
      }),
    ).toEqual([]);
  });

  it('fails closed: no context, no attempts', async () => {
    const n = await withTransactionContext(
      api.writer,
      scopeContext([]),
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM assessment.attempts`))
          .rows[0]?.n,
    );
    expect(n).toBe(0);
  });

  const LINK_INDEX =
    /Index Only Scan using student_tenant_links_scope_idx|Index Scan using student_tenant_links_scope_idx|Bitmap Index Scan on student_tenant_links_scope_idx/;
  const STUDENT_INDEX = /Index Cond: \(student_id = ANY \(\(InitPlan \d+\)\.col1\)\)/;

  it('reads the context once per statement and reads attempts through the student_id index (EXPLAIN)', async () => {
    const plan = await explain([tenantId(1)], 'SELECT * FROM assessment.attempts');

    // The context functions and the in-scope array run once, as InitPlans.
    expect(plan).toMatch(/InitPlan/);
    // The in-scope students come from the (tenant_id, student_id) index.
    expect(plan).toMatch(LINK_INDEX);
    // The D4 fallback (Q-10): the array is an index condition on attempts,
    // so no full scan and no hashed SubPlan per row.
    expect(plan).toMatch(STUDENT_INDEX);
    expect(plan).not.toMatch(/Seq Scan on attempts|hashed SubPlan/);
    console.info(`academic RLS plan, one franchise, policy only:\n${plan}`);
  });

  it("reads a student's own attempts through the student_id index without a filter (EXPLAIN)", async () => {
    const me = studentId(7);
    const plan = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: me, scopeAll: false },
      async (tx) =>
        (
          await tx.execute<{ 'QUERY PLAN': string }>(
            sql.raw('EXPLAIN (COSTS OFF) SELECT * FROM assessment.attempts'),
          )
        ).rows
          .map((row) => row['QUERY PLAN'])
          .join('\n'),
    );
    expect(plan).toMatch(STUDENT_INDEX);
    expect(plan).not.toMatch(/Seq Scan on attempts/);
    console.info(`academic RLS plan, self scope, policy only:\n${plan}`);
  });

  it('gives HQ every attempt with a one-time filter and no link lookup (EXPLAIN)', async () => {
    const plan = await explain('hq', 'SELECT count(*) FROM assessment.attempts');

    expect(plan).toMatch(/InitPlan/);
    expect(plan).not.toMatch(/student_tenant_links/);
    console.info(`academic RLS plan, HQ scope:\n${plan}`);
  });
});
