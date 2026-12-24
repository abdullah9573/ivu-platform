import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  STUDENT_SCOPE_FIXTURE_SQL,
  fixtureStudentId,
  fixtureTenantId,
} from '../testing/academic-fixtures.js';
import {
  checkCrossTenantIsolation,
  checkStudentScopeIsolation,
  type CrossTenantKitOptions,
  type StudentScopeKitOptions,
} from '../testing/cross-tenant-kit.js';
import { connect } from '../testing/test-database.js';

// The kit must catch a broken wall, or a passing kit proves nothing. Each
// fixture table here has one deliberate hole (scratch database only).

const DB = 'scratch_kit' as const;
const TENANT_A = '01900000-0000-7000-8000-00000000000a';
const TENANT_B = '01900000-0000-7000-8000-00000000000b';

function table(name: string, policies: string): string {
  return `
    CREATE TABLE integrations.${name} (tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT app.uuidv7(),
                                   note text NOT NULL DEFAULT 'x', PRIMARY KEY (tenant_id, id));
    INSERT INTO integrations.${name} (tenant_id) VALUES ('${TENANT_A}'), ('${TENANT_B}');
    ALTER TABLE integrations.${name} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE integrations.${name} FORCE ROW LEVEL SECURITY;
    ${policies}
    GRANT SELECT, INSERT, UPDATE, DELETE ON integrations.${name} TO app_api;`;
}

const OWN = 'tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])';

describe('cross-tenant kit catches broken walls', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    await migrator.query(
      'CREATE SCHEMA integrations; GRANT USAGE ON SCHEMA integrations TO app_api',
    );
    await migrator.query(
      table(
        'leaky_read',
        `CREATE POLICY r ON integrations.leaky_read FOR SELECT TO app_api USING (true);`,
      ) +
        table(
          'leaky_write',
          `CREATE POLICY r ON integrations.leaky_write FOR SELECT TO app_api USING (true);
           CREATE POLICY u ON integrations.leaky_write FOR UPDATE TO app_api USING (true);
           CREATE POLICY d ON integrations.leaky_write FOR DELETE TO app_api USING (true);
           CREATE POLICY i ON integrations.leaky_write FOR INSERT TO app_api WITH CHECK (true);`,
        ) +
        table(
          'sealed',
          `CREATE POLICY r ON integrations.sealed FOR SELECT TO app_api USING (${OWN});
           CREATE POLICY i ON integrations.sealed FOR INSERT TO app_api WITH CHECK (${OWN});`,
        ),
    );
  });

  afterAll(async () => {
    await migrator.end();
  });

  const base: Omit<CrossTenantKitOptions, 'table'> = {
    database: DB,
    tenantColumn: 'tenant_id',
    own: TENANT_A,
    other: TENANT_B,
    roles: ['app_api', 'app_worker'],
    updateColumn: 'note',
  };

  it('reports reads outside the scope and reads without context', async () => {
    const violations = await checkCrossTenantIsolation({
      ...base,
      table: 'integrations.leaky_read',
    });
    expect(violations).toEqual([
      'app_api on integrations.leaky_read: reads 1 row(s) outside its scope',
      'app_api on integrations.leaky_read: reads rows with no tenant context',
    ]);
  });

  it('reports updates, deletes and inserts of another tenant', async () => {
    const violations = await checkCrossTenantIsolation({
      ...base,
      table: 'integrations.leaky_write',
      insertProbe: (tenant) =>
        sql`INSERT INTO integrations.leaky_write (tenant_id) VALUES (${tenant}::uuid)`,
    });
    // UPDATE ... WHERE and DELETE ... WHERE also need the SELECT policy, so
    // a write hole comes with a read hole in PostgreSQL.
    expect(violations).toEqual([
      'app_api on integrations.leaky_write: reads 1 row(s) outside its scope',
      'app_api on integrations.leaky_write: reads rows with no tenant context',
      "app_api on integrations.leaky_write: updates another tenant's rows",
      "app_api on integrations.leaky_write: deletes another tenant's rows",
      'app_api on integrations.leaky_write: inserts a row for another tenant',
    ]);
  });

  it('reports a reader that sees nothing, so an empty probe never passes silently', async () => {
    const violations = await checkCrossTenantIsolation({
      ...base,
      table: 'integrations.sealed',
      readers: ['app_api', 'app_worker'],
    });
    expect(violations).toEqual([
      'app_worker on integrations.sealed: cannot read its own rows, so the probe proves nothing',
    ]);
  });

  it('changes nothing: every probe is rolled back', async () => {
    const { rows } = await migrator.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM integrations.leaky_write)::int AS n`,
    );
    // The owner is bound by FORCE and has no policy, so count as the owner
    // is 0; count through the probe role instead.
    expect(rows[0]?.n).toBe(0);
    const api = await connect('app_api', DB);
    try {
      await api.query('BEGIN');
      await api.query(`SET LOCAL app.tenant_ids = '{${TENANT_A},${TENANT_B}}'`);
      const { rows: visible } = await api.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM integrations.leaky_write',
      );
      expect(visible[0]?.n).toBe(2);
    } finally {
      await api.query('ROLLBACK');
      await api.end();
    }
  });
});

// Student-scope mode (kinds S and M; Milestone 1 task 8, review N-2). Each
// fixture table below has one deliberate hole in its academic wall.
const FRANCHISE_A = fixtureTenantId(0xa1);
const FRANCHISE_B = fixtureTenantId(0xb1);
const LINKED = fixtureStudentId(0x11); // at A now
const AT_B = fixtureStudentId(0x12); // at B now
const MOVED = fixtureStudentId(0x13); // at A last year, at B now (DM-6)

const IN_SCOPE =
  'student_id = ANY ((SELECT array_agg(s.student_id) FROM app.scope_students s)::uuid[])';

function academicTable(name: string, mixed: boolean, policies: string): string {
  return `
    CREATE TABLE assessment.${name} (id uuid PRIMARY KEY DEFAULT app.uuidv7(),
      tenant_id uuid NOT NULL DEFAULT '${FRANCHISE_A}', student_id uuid ${mixed ? '' : 'NOT NULL'},
      note text NOT NULL DEFAULT 'x');
    INSERT INTO assessment.${name} (student_id) VALUES ('${LINKED}'), ('${AT_B}'), ('${MOVED}');
    ${mixed ? `INSERT INTO assessment.${name} (tenant_id, student_id) VALUES ('${FRANCHISE_B}', NULL);` : ''}
    ALTER TABLE assessment.${name} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE assessment.${name} FORCE ROW LEVEL SECURITY;
    ${policies}
    GRANT SELECT, INSERT, UPDATE, DELETE ON assessment.${name} TO app_api;`;
}

describe('cross-tenant kit, student-scope mode, catches broken academic walls', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    await migrator.query(STUDENT_SCOPE_FIXTURE_SQL);
    // FORCE binds the owner too: lifted for the fixture rows only.
    await migrator.query(`
      ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY;
      INSERT INTO sis.student_tenant_links VALUES
        ('${LINKED}', '${FRANCHISE_A}', '2026-01-01', NULL),
        ('${AT_B}', '${FRANCHISE_B}', '2026-01-01', NULL),
        ('${MOVED}', '${FRANCHISE_A}', '2025-01-01', '2025-12-31'),
        ('${MOVED}', '${FRANCHISE_B}', '2026-01-01', NULL);
      ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY;
      CREATE SCHEMA assessment; GRANT USAGE ON SCHEMA assessment TO app_api;`);
    await migrator.query(
      academicTable(
        'open_read',
        false,
        `CREATE POLICY r ON assessment.open_read FOR SELECT TO app_api USING (true);`,
      ) +
        // Reads the links without the validity window: a closed link still
        // gives access (DM-6 broken).
        academicTable(
          'stale_links',
          false,
          `CREATE POLICY r ON assessment.stale_links FOR SELECT TO app_api
             USING (student_id IN (SELECT l.student_id FROM sis.student_tenant_links l
                                    WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])));`,
        ) +
        // The PR3-D5 bug: a kind M row with a student passes on tenant_id.
        academicTable(
          'tenant_or',
          true,
          `CREATE POLICY r ON assessment.tenant_or FOR SELECT TO app_api
             USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) OR ${IN_SCOPE});`,
        ) +
        academicTable(
          'write_hole',
          false,
          `CREATE POLICY r ON assessment.write_hole FOR SELECT TO app_api USING (${IN_SCOPE});
           CREATE POLICY u ON assessment.write_hole FOR UPDATE TO app_api USING (true);
           CREATE POLICY i ON assessment.write_hole FOR INSERT TO app_api WITH CHECK (true);`,
        ) +
        academicTable(
          'sealed',
          false,
          `CREATE POLICY r ON assessment.sealed FOR SELECT TO app_api USING (${IN_SCOPE});`,
        ),
    );
  });

  afterAll(async () => {
    await migrator.end();
  });

  const base: Omit<StudentScopeKitOptions, 'table'> = {
    database: DB,
    franchise: { tenantIds: [FRANCHISE_A], linked: LINKED, unlinked: [AT_B, MOVED] },
    self: { student: LINKED, other: AT_B },
    roles: ['app_api', 'app_worker'],
    updateColumn: 'note',
    updateValue: sql`'planted'`,
  };

  it('reports every out-of-scope read for both callers, and reads without context', async () => {
    expect(await checkStudentScopeIsolation({ ...base, table: 'assessment.open_read' })).toEqual([
      'app_api on assessment.open_read (franchise): reads 2 row(s) of students outside app.scope_students',
      'app_api on assessment.open_read (franchise): reads 2 row(s) of out-of-scope students',
      'app_api on assessment.open_read (self): reads 2 row(s) of students outside app.scope_students',
      'app_api on assessment.open_read (self): reads 1 row(s) of out-of-scope students',
      'app_api on assessment.open_read: reads rows with no context',
    ]);
  });

  it('reports a policy that ignores a closed link (DM-6)', async () => {
    expect(await checkStudentScopeIsolation({ ...base, table: 'assessment.stale_links' })).toEqual([
      'app_api on assessment.stale_links (franchise): reads 1 row(s) of students outside app.scope_students',
      'app_api on assessment.stale_links (franchise): reads 1 row(s) of out-of-scope students',
    ]);
  });

  it('reports a kind M policy that lets a student row through on tenant_id (PR3-D5)', async () => {
    expect(
      await checkStudentScopeIsolation({
        ...base,
        table: 'assessment.tenant_or',
        tenantColumn: 'tenant_id',
        franchise: { ...base.franchise, otherTenant: FRANCHISE_B },
      }),
    ).toEqual([
      'app_api on assessment.tenant_or (franchise): reads 2 row(s) of students outside app.scope_students',
      'app_api on assessment.tenant_or (franchise): reads 2 row(s) of out-of-scope students',
    ]);
  });

  it('reports a loose update policy that a correct read policy would mask, and inserts', async () => {
    expect(
      await checkStudentScopeIsolation({
        ...base,
        table: 'assessment.write_hole',
        insertProbe: (student) =>
          sql`INSERT INTO assessment.write_hole (student_id) VALUES (${student}::uuid)`,
      }),
    ).toEqual([
      // UPDATE ... WHERE also needs the SELECT policy, so only the blind
      // update (no column read) reaches the loose UPDATE policy.
      'app_api on assessment.write_hole (franchise): a blind update changes 3 row(s), it reads 1',
      'app_api on assessment.write_hole (franchise): inserts a row for an out-of-scope student',
      'app_api on assessment.write_hole (franchise): inserts a row for an out-of-scope student',
      'app_api on assessment.write_hole (self): a blind update changes 3 row(s), it reads 1',
      'app_api on assessment.write_hole (self): inserts a row for an out-of-scope student',
    ]);
  });

  it('reports a reader that sees nothing, and passes a sealed table', async () => {
    expect(
      await checkStudentScopeIsolation({
        ...base,
        table: 'assessment.sealed',
        readers: ['app_api', 'app_worker'],
      }),
    ).toEqual([
      'app_worker on assessment.sealed (franchise): cannot read rows in its scope, so the probe proves nothing',
      'app_worker on assessment.sealed (self): cannot read rows in its scope, so the probe proves nothing',
    ]);
  });
});
