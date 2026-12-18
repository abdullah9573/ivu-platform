import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  checkCrossTenantIsolation,
  type CrossTenantKitOptions,
} from '../testing/cross-tenant-kit.js';
import { connect } from '../testing/test-database.js';

// The kit must catch a broken wall, or a passing kit proves nothing. Each
// fixture table here has one deliberate hole (scratch database only).

const DB = 'scratch_kit' as const;
const TENANT_A = '01900000-0000-7000-8000-00000000000a';
const TENANT_B = '01900000-0000-7000-8000-00000000000b';

function table(name: string, policies: string): string {
  return `
    CREATE TABLE services.${name} (tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT app.uuidv7(),
                                   note text NOT NULL DEFAULT 'x', PRIMARY KEY (tenant_id, id));
    INSERT INTO services.${name} (tenant_id) VALUES ('${TENANT_A}'), ('${TENANT_B}');
    ALTER TABLE services.${name} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE services.${name} FORCE ROW LEVEL SECURITY;
    ${policies}
    GRANT SELECT, INSERT, UPDATE, DELETE ON services.${name} TO app_api;`;
}

const OWN = 'tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])';

describe('cross-tenant kit catches broken walls', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator', DB);
    await migrator.query('CREATE SCHEMA services; GRANT USAGE ON SCHEMA services TO app_api');
    await migrator.query(
      table(
        'leaky_read',
        `CREATE POLICY r ON services.leaky_read FOR SELECT TO app_api USING (true);`,
      ) +
        table(
          'leaky_write',
          `CREATE POLICY r ON services.leaky_write FOR SELECT TO app_api USING (true);
           CREATE POLICY u ON services.leaky_write FOR UPDATE TO app_api USING (true);
           CREATE POLICY d ON services.leaky_write FOR DELETE TO app_api USING (true);
           CREATE POLICY i ON services.leaky_write FOR INSERT TO app_api WITH CHECK (true);`,
        ) +
        table(
          'sealed',
          `CREATE POLICY r ON services.sealed FOR SELECT TO app_api USING (${OWN});
           CREATE POLICY i ON services.sealed FOR INSERT TO app_api WITH CHECK (${OWN});`,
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
      table: 'services.leaky_read',
    });
    expect(violations).toEqual([
      'app_api on services.leaky_read: reads 1 row(s) outside its scope',
      'app_api on services.leaky_read: reads rows with no tenant context',
    ]);
  });

  it('reports updates, deletes and inserts of another tenant', async () => {
    const violations = await checkCrossTenantIsolation({
      ...base,
      table: 'services.leaky_write',
      insertProbe: (tenant) =>
        sql`INSERT INTO services.leaky_write (tenant_id) VALUES (${tenant}::uuid)`,
    });
    // UPDATE ... WHERE and DELETE ... WHERE also need the SELECT policy, so
    // a write hole comes with a read hole in PostgreSQL.
    expect(violations).toEqual([
      'app_api on services.leaky_write: reads 1 row(s) outside its scope',
      'app_api on services.leaky_write: reads rows with no tenant context',
      "app_api on services.leaky_write: updates another tenant's rows",
      "app_api on services.leaky_write: deletes another tenant's rows",
      'app_api on services.leaky_write: inserts a row for another tenant',
    ]);
  });

  it('reports a reader that sees nothing, so an empty probe never passes silently', async () => {
    const violations = await checkCrossTenantIsolation({
      ...base,
      table: 'services.sealed',
      readers: ['app_api', 'app_worker'],
    });
    expect(violations).toEqual([
      'app_worker on services.sealed: cannot read its own rows, so the probe proves nothing',
    ]);
  });

  it('changes nothing: every probe is rolled back', async () => {
    const { rows } = await migrator.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM services.leaky_write)::int AS n`,
    );
    // The owner is bound by FORCE and has no policy, so count as the owner
    // is 0; count through the probe role instead.
    expect(rows[0]?.n).toBe(0);
    const api = await connect('app_api', DB);
    try {
      await api.query('BEGIN');
      await api.query(`SET LOCAL app.tenant_ids = '{${TENANT_A},${TENANT_B}}'`);
      const { rows: visible } = await api.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM services.leaky_write',
      );
      expect(visible[0]?.n).toBe(2);
    } finally {
      await api.query('ROLLBACK');
      await api.end();
    }
  });
});
