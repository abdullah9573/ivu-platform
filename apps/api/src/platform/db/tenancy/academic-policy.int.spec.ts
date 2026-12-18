import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext } from '../context/transaction-context.js';
import { checkCrossTenantIsolation } from '../testing/cross-tenant-kit.js';
import { hqContext, scopeContext } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';

// Prototype of the academic RLS policy (database design D4; 02 §5 "academic
// RLS"; threat model PG-11) on fixture tables: sis.student_tenant_links and
// assessment.attempts exist only in this scratch database until their
// modules are built. The policy is the D4 form, one non-correlated
// IN (subquery) over app.scope_students. The plans this test asserts are
// recorded in apps/api/db/explain/academic-rls-prototype.md. The full load
// test (20,000 students, 2 million attempts, p95 under 50 ms) is Q-10.

const DB = 'scratch_academic';
const TENANTS = 200;
const STUDENTS = 20_000;
const ATTEMPTS_PER_STUDENT = 3;

/** Deterministic fixture ids: tenant n and student n as UUIDs. */
function tenantId(n: number): string {
  return `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

const FIXTURE_SQL = `
  CREATE SCHEMA sis;
  CREATE SCHEMA assessment;
  CREATE TABLE sis.student_tenant_links (
    student_id uuid NOT NULL, tenant_id uuid NOT NULL,
    valid_from timestamptz NOT NULL, valid_to timestamptz,
    PRIMARY KEY (student_id, tenant_id, valid_from));
  CREATE INDEX student_tenant_links_scope_idx
    ON sis.student_tenant_links (tenant_id, student_id) INCLUDE (valid_from, valid_to);
  CREATE TABLE assessment.attempts (
    id uuid PRIMARY KEY DEFAULT app.uuidv7(), student_id uuid NOT NULL,
    status text NOT NULL, UNIQUE (student_id, id));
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
  INSERT INTO assessment.attempts (student_id, status)
  SELECT ('01910000-0000-7000-8000-' || lpad(to_hex(k), 12, '0'))::uuid, 'submitted'
    FROM generate_series(1, ${STUDENTS}) k, generate_series(1, ${ATTEMPTS_PER_STUDENT});
  ANALYZE sis.student_tenant_links;
  ANALYZE assessment.attempts;

  CREATE VIEW app.scope_students WITH (security_invoker = true) AS
    SELECT (SELECT app.person_id()) AS student_id
     WHERE (SELECT app.person_id()) IS NOT NULL
    UNION ALL
    SELECT l.student_id
      FROM sis.student_tenant_links l
     WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
       AND l.valid_from <= now()
       AND (l.valid_to IS NULL OR l.valid_to > now());

  ALTER TABLE sis.student_tenant_links ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
  CREATE POLICY links_select ON sis.student_tenant_links FOR SELECT TO app_api
    USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
           OR student_id = (SELECT app.person_id()));
  CREATE POLICY links_hq_select ON sis.student_tenant_links FOR SELECT TO app_api_hq
    USING ((SELECT app.scope_all()));

  ALTER TABLE assessment.attempts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE assessment.attempts FORCE ROW LEVEL SECURITY;
  CREATE POLICY academic_scope ON assessment.attempts FOR SELECT TO app_api
    USING (student_id IN (SELECT student_id FROM app.scope_students));
  CREATE POLICY academic_hq ON assessment.attempts FOR SELECT TO app_api_hq
    USING ((SELECT app.scope_all()));

  GRANT USAGE ON SCHEMA sis, assessment TO app_api, app_api_hq;
  GRANT SELECT ON sis.student_tenant_links, assessment.attempts TO app_api, app_api_hq;
  GRANT SELECT ON app.scope_students TO app_api, app_api_hq;
`;

function studentId(k: number): string {
  return `01910000-0000-7000-8000-${k.toString(16).padStart(12, '0')}`;
}

describe('academic RLS policy prototype (D4, DB-9)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  let hq: DatabaseClients;

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    await migrator.query(FIXTURE_SQL);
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
    // The kit probes tenant-keyed rows. Student-keyed (S) and mixed (M)
    // tables need a student-scope mode in the kit before Phase 3; until
    // then the attempts wall is proven by the count tests above.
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

  it('reads the context once per statement and finds in-scope students through the link index (EXPLAIN)', async () => {
    const plan = await explain([tenantId(1)], 'SELECT * FROM assessment.attempts');

    // The context functions run once, as InitPlans, not per row.
    expect(plan).toMatch(/InitPlan/);
    // The in-scope students come from the (tenant_id, student_id) index.
    expect(plan).toMatch(LINK_INDEX);
    // Recorded finding: PostgreSQL keeps the policy's IN (subquery) as a
    // hashed SubPlan (security quals are not pulled up into a join), so the
    // policy alone scans every attempt. Built once per statement, but the
    // scan grows with the table (decision log 2026-12-18, Q-10).
    expect(plan).toMatch(/Seq Scan on attempts[\s\S]*hashed SubPlan/);
    console.info(`academic RLS plan, one franchise, policy only:\n${plan}`);
  });

  it('records the plan when the query also filters explicitly (D3, EXPLAIN; finding for Q-10)', async () => {
    // D3: application queries repeat the scope filter. At this size the
    // planner still prefers a hash semi-join over a full scan of attempts:
    // it cannot see how many tenants app.tenant_ids() holds. Whether the
    // student_id index wins at 2 million attempts is the Q-10 load test.
    const plan = await explain(
      [tenantId(1)],
      'SELECT * FROM assessment.attempts WHERE student_id IN (SELECT student_id FROM app.scope_students)',
    );

    expect(plan).toMatch(/InitPlan/);
    expect(plan).toMatch(LINK_INDEX);
    console.info(`academic RLS plan, one franchise, explicit filter:\n${plan}`);
  });

  it('uses the student_id index for a student who filters on their own id (EXPLAIN)', async () => {
    const me = studentId(7);
    const plan = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: me, scopeAll: false },
      async (tx) =>
        (
          await tx.execute<{ 'QUERY PLAN': string }>(
            sql.raw(
              `EXPLAIN (COSTS OFF) SELECT * FROM assessment.attempts WHERE student_id = '${me}'`,
            ),
          )
        ).rows
          .map((row) => row['QUERY PLAN'])
          .join('\n'),
    );
    expect(plan).toMatch(/attempts_student_id_id_key/);
    console.info(`academic RLS plan, self scope, explicit filter:\n${plan}`);
  });

  it('gives HQ every attempt with a one-time filter and no link lookup (EXPLAIN)', async () => {
    const plan = await explain('hq', 'SELECT count(*) FROM assessment.attempts');

    expect(plan).toMatch(/InitPlan/);
    expect(plan).not.toMatch(/student_tenant_links/);
    console.info(`academic RLS plan, HQ scope:\n${plan}`);
  });
});
