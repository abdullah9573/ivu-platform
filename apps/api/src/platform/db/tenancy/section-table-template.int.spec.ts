import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { runDatabaseChecks } from '../checks/database-checks.js';
import { RLS_MANIFEST, type ManifestTable } from '../checks/rls-manifest.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext, type TransactionContext } from '../context/transaction-context.js';
import { checkMigrationSafety } from '../migrations/migration-safety.js';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
} from '../testing/academic-fixtures.js';
import {
  SECTION_SCOPE_FIXTURE_SQL,
  fixtureSectionId,
  renderSectionTableTemplate,
} from '../testing/section-fixtures.js';
import {
  checkSectionScopeIsolation,
  type SectionScopeCaller,
} from '../testing/section-scope-kit.js';
import { hqContext } from '../testing/tenancy-fixtures.js';
import { connect, createTestClients } from '../testing/test-database.js';
import { probe, probeContext, rowCount } from '../testing/cross-tenant-kit.js';

// The section-scoped table template, db/templates/section-scoped-table.sql
// (Milestone 2 task 13; database design D2 kind C, D4; data model 2.19.1).
// Classmates of two franchises share section S1; the rendered template must
// pass the migration-safety rules, the database checks and the section mode
// of the cross-tenant kit for every login role: a non-member of any tenant
// sees nothing of the section, members and section staff see it, and
// franchise staff see only their own students' rows.

const DB = 'scratch_section_template';
const FRANCHISE_A = fixtureTenantId(0xa);
const FRANCHISE_B = fixtureTenantId(0xb);
const S1 = fixtureSectionId(1);
const S2 = fixtureSectionId(2);
const AT_A = fixtureStudentId(1); // franchise A's student, in S1
const AT_B = fixtureStudentId(2); // franchise B's student, in S1 (a classmate)
const AT_A_S2 = fixtureStudentId(3); // franchise A's student, in S2 only
const LEFT = fixtureStudentId(4); // franchise A's student, left S1 last year
const TEACHER = fixtureStudentId(0x7e); // S1's teacher (a person id, no tenant scope)
const STAFF_A = fixtureStudentId(0x5a); // franchise A's staff member (not in any section)
const STAFF_B = fixtureStudentId(0x5b); // franchise B's staff member
const STAFF_C = fixtureStudentId(0x5c); // franchise C's staff member: no students, no section
const FRANCHISE_C = fixtureTenantId(0xc);

const ENTRY: ManifestTable = {
  table: 'integrations.posts',
  kind: 'C',
  scopeColumns: ['section_id', 'author_person_id'],
  grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'] },
  columnGrants: {
    app_api: { section_id: ['INSERT'], author_person_id: ['INSERT'], body: ['INSERT'] },
  },
};

const FIXTURE_ROWS = `
  ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.section_memberships NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE integrations.posts NO FORCE ROW LEVEL SECURITY;
  INSERT INTO sis.student_tenant_links VALUES
    ('${AT_A}', '${FRANCHISE_A}', '2026-01-01', NULL),
    ('${AT_B}', '${FRANCHISE_B}', '2026-01-01', NULL),
    ('${AT_A_S2}', '${FRANCHISE_A}', '2026-01-01', NULL),
    ('${LEFT}', '${FRANCHISE_A}', '2026-01-01', NULL);
  INSERT INTO sis.section_memberships (student_id, section_id, valid_from, valid_to) VALUES
    ('${AT_A}', '${S1}', '2026-01-01', NULL),
    ('${AT_B}', '${S1}', '2026-01-01', NULL),
    ('${AT_A_S2}', '${S2}', '2026-01-01', NULL),
    ('${LEFT}', '${S1}', '2025-01-01', '2025-12-31');
  INSERT INTO sis.section_staff (section_id, person_id, roster_role, created_by, updated_by)
    VALUES ('${S1}', '${TEACHER}', 'teacher', '${TEACHER}', '${TEACHER}');
  INSERT INTO integrations.posts (section_id, author_person_id, body) VALUES
    ('${S1}', '${AT_A}', 'Example post A'), ('${S1}', '${AT_B}', 'Example post B'),
    ('${S1}', '${TEACHER}', 'Example post T'), ('${S1}', '${LEFT}', 'Example old post'),
    ('${S2}', '${AT_A_S2}', 'Example post C');
  ALTER TABLE integrations.posts FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.section_memberships FORCE ROW LEVEL SECURITY;
  ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
`;

/** The probe's callers and what the wall lets each of them see. */
const CALLERS: readonly SectionScopeCaller[] = [
  {
    name: 'member',
    personId: AT_A,
    tenantIds: [],
    sections: [S1],
    students: [AT_A],
    mustSee: true,
    foreignSection: S2,
  },
  {
    name: 'classmate of franchise B',
    personId: AT_B,
    tenantIds: [],
    sections: [S1],
    students: [AT_B],
    mustSee: true,
    foreignSection: S2,
  },
  {
    name: 'section teacher',
    personId: TEACHER,
    tenantIds: [],
    sections: [S1],
    students: [TEACHER],
    mustSee: true,
    foreignSection: S2,
  },
  {
    name: 'student of another section',
    personId: AT_A_S2,
    tenantIds: [],
    sections: [S2],
    students: [AT_A_S2],
    mustSee: true,
    foreignSection: S1,
  },
  {
    name: 'former member',
    personId: LEFT,
    tenantIds: [],
    sections: [],
    students: [LEFT],
    mustSee: true,
    foreignSection: S1,
  },
  {
    name: 'franchise A staff',
    personId: STAFF_A,
    tenantIds: [FRANCHISE_A],
    sections: [],
    students: [AT_A, AT_A_S2, LEFT],
    mustSee: true,
    foreignSection: S1,
  },
  {
    name: 'franchise B staff',
    personId: STAFF_B,
    tenantIds: [FRANCHISE_B],
    sections: [],
    students: [AT_B],
    mustSee: true,
    foreignSection: S1,
  },
  {
    name: 'staff of a third franchise',
    personId: STAFF_C,
    tenantIds: [FRANCHISE_C],
    sections: [],
    students: [],
    mustSee: false,
    foreignSection: S1,
  },
];

describe('section-scoped table template (kind C, D4)', () => {
  let migrator: pg.Client;
  let api: DatabaseClients;
  let hq: DatabaseClients;
  let template: string;

  const authors = (client: DatabaseClients, context: TransactionContext) =>
    withTransactionContext(client.writer, context, async (tx) =>
      (
        await tx.execute<{ author: string }>(
          sql`SELECT author_person_id::text AS author FROM integrations.posts ORDER BY author`,
        )
      ).rows.map((row) => row.author),
    );

  beforeAll(async () => {
    template = await renderSectionTableTemplate('integrations', 'posts');
    migrator = await connect('app_migrator', DB);
    await migrator.query(`REVOKE TEMPORARY ON DATABASE ${DB} FROM PUBLIC`);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    await migrator.query(SECTION_SCOPE_FIXTURE_SQL);
    await migrator.query('CREATE SCHEMA integrations');
    await migrator.query('GRANT USAGE ON SCHEMA integrations TO app_api, app_api_hq');
    await migrator.query(template);
    await migrator.query(FIXTURE_ROWS);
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
        relativePath: 'integrations/20270103000000_posts.pre.sql',
        phase: 'pre',
        transactional: true,
        sql: template,
      }),
    ).toEqual([]);
  });

  it('passes the database checks with its manifest entry (kind C)', async () => {
    expect(await runDatabaseChecks(migrator, { manifest: [...RLS_MANIFEST, ENTRY] })).toEqual([]);
  });

  it('keeps every caller inside the section wall for every login role', async () => {
    expect(
      await checkSectionScopeIsolation({
        database: DB,
        table: 'integrations.posts',
        studentColumn: 'author_person_id',
        callers: CALLERS,
        readers: ['app_api'],
        updateColumn: 'body',
        updateValue: sql`'planted'`,
        insertProbe: (section, author) =>
          sql`INSERT INTO integrations.posts (section_id, author_person_id, body)
              VALUES (${section}::uuid, ${author}::uuid, 'planted')`,
      }),
    ).toEqual([]);
  });

  it('shows franchise staff outside the section only their own students rows', async () => {
    const context = { tenantIds: [FRANCHISE_A], personId: STAFF_A, scopeAll: false };
    expect(await authors(api, context)).toEqual([AT_A, AT_A_S2, LEFT].sort());
  });

  it('shows a member the whole section, a classmate from another franchise included', async () => {
    const context = { tenantIds: [], personId: AT_A, scopeAll: false };
    expect(await authors(api, context)).toEqual([AT_A, AT_B, LEFT, TEACHER].sort());
  });

  it('lets a member post in their own section, as themself', async () => {
    const outcome = await probe(api, probeContext([], AT_A), async (tx) =>
      rowCount(
        await tx.execute(
          sql`INSERT INTO integrations.posts (section_id, author_person_id, body)
              VALUES (${S1}::uuid, ${AT_A}::uuid, 'Example new post')`,
        ),
      ),
    );
    expect(outcome).toEqual({ kind: 'ok', value: 1 });
  });

  it('gives app_api_hq every row only with all-tenant scope', async () => {
    expect(await authors(hq, hqContext())).toHaveLength(5);
    expect(
      await authors(hq, { tenantIds: [FRANCHISE_A], personId: null, scopeAll: false }),
    ).toEqual([]);
  });
});
