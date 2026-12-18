import type pg from 'pg';
import { LOGIN_ROLES } from '../roles.js';
import { connect } from '../testing/test-database.js';

// Proves the two RLS walls of D3 / D17 on real tables (TEN-01, TEN-02,
// threat model PG-2): FORCE ROW LEVEL SECURITY binds the table owner too, and
// no login role can read past RLS when no policy lets it.

const TENANT_A = '01900000-0000-7000-8000-00000000000a';

describe('row-level security walls (D3, D17)', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_force');
    await migrator.query(`
      CREATE SCHEMA core;
      CREATE TABLE core.forced (tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT app.uuidv7(),
                                PRIMARY KEY (tenant_id, id));
      CREATE TABLE core.not_forced (tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT app.uuidv7(),
                                    PRIMARY KEY (tenant_id, id));
      INSERT INTO core.forced (tenant_id) VALUES ('${TENANT_A}');
      INSERT INTO core.not_forced (tenant_id) VALUES ('${TENANT_A}');
      ALTER TABLE core.forced ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.forced FORCE ROW LEVEL SECURITY;
      ALTER TABLE core.not_forced ENABLE ROW LEVEL SECURITY;
      GRANT USAGE ON SCHEMA core TO ${LOGIN_ROLES.join(', ')};
      GRANT SELECT, INSERT ON core.forced TO ${LOGIN_ROLES.join(', ')};
    `);
  });

  afterAll(async () => {
    await migrator.query('DROP SCHEMA core CASCADE');
    await migrator.end();
  });

  it('blocks the table owner by RLS when the table has FORCE (no owner policy, no rows)', async () => {
    const { rows } = await migrator.query('SELECT * FROM core.forced');

    expect(rows).toEqual([]);
    await expect(
      migrator.query(`INSERT INTO core.forced (tenant_id) VALUES ('${TENANT_A}')`),
    ).rejects.toThrow(/row-level security/);
  });

  it('shows why FORCE is required: without it the owner skips RLS', async () => {
    const { rows } = await migrator.query('SELECT * FROM core.not_forced');

    expect(rows).toHaveLength(1);
  });

  it.each(LOGIN_ROLES)('lets %s neither read nor write past RLS without a policy', async (role) => {
    const client = await connect(role, 'scratch_force');
    try {
      const { rows } = await client.query('SELECT * FROM core.forced');

      expect(rows).toEqual([]);
      await expect(
        client.query(`INSERT INTO core.forced (tenant_id) VALUES ('${TENANT_A}')`),
      ).rejects.toThrow(/row-level security/);
      await expect(client.query('SET row_security = off')).resolves.toBeDefined();
      await expect(client.query('SELECT * FROM core.forced')).rejects.toThrow(/row-level security/);
    } finally {
      await client.end();
    }
  });
});
