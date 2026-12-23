import { createHash } from 'node:crypto';
import type pg from 'pg';
import { loadMigrations, type MigrationFile } from '../migrations/migration-files.js';
import { MIGRATIONS_DIR } from '../migrations/paths.js';
import { runMigrations } from '../migrations/runner.js';
import { connect } from '../testing/test-database.js';
import { runDatabaseChecks } from './database-checks.js';
import { RLS_MANIFEST, type ManifestTable } from './rls-manifest.js';

// Expand and contract across two releases (D20, review DOM-SF2 and the
// follow-up security check). Release 2 adds a table in its pre-deploy
// migration and drops the old one in its post-deploy migration. Its manifest
// marks the old table `dropping: true`: the entry passes once the table is
// gone, but while it exists every RLS, policy and grant rule still applies.
// The full manifest check runs after every phase, so no new table can stay
// without RLS during the rollout.

function fixture(version: string, phase: 'pre' | 'post', sql: string): MigrationFile {
  return {
    version,
    name: `deploy_${version}`,
    folder: 'integrations',
    relativePath: `integrations/${version}_deploy.${phase}.sql`,
    phase,
    transactional: true,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
  };
}

function tenantTable(name: string): string {
  return `
    CREATE TABLE integrations.${name} (tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT app.uuidv7(),
                               PRIMARY KEY (tenant_id, id));
    COMMENT ON COLUMN integrations.${name}.tenant_id IS 'class=internal';
    COMMENT ON COLUMN integrations.${name}.id IS 'class=internal';
    ALTER TABLE integrations.${name} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE integrations.${name} FORCE ROW LEVEL SECURITY;
    CREATE POLICY ${name}_select ON integrations.${name} FOR SELECT TO app_api USING (false);
    GRANT SELECT ON integrations.${name} TO app_api;`;
}

function entry(name: string, dropping = false): ManifestTable {
  return {
    table: `integrations.${name}`,
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    ...(dropping ? { dropping: true } : {}),
  };
}

const RELEASE_1 = fixture(
  '20270101000001',
  'pre',
  `CREATE SCHEMA integrations; GRANT USAGE ON SCHEMA integrations TO app_api; ${tenantTable('old_items')}`,
);
const RELEASE_2_PRE = fixture('20270201000001', 'pre', tenantTable('new_items'));
const RELEASE_2_POST = fixture('20270201000002', 'post', 'DROP TABLE integrations.old_items;');

describe('database checks across an expand and contract deploy (D20)', () => {
  let migrator: pg.Client;
  let committed: MigrationFile[];

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_deploy');
    // Like the real database (docker/postgres/init): no PUBLIC TEMPORARY.
    await migrator.query('REVOKE TEMPORARY ON DATABASE scratch_deploy FROM PUBLIC');
    committed = await loadMigrations(MIGRATIONS_DIR);
  });

  afterAll(async () => {
    await migrator.end();
  });

  it('deploys release 2 cleanly: the full checks pass after pre and after post', async () => {
    await runMigrations({ client: migrator, migrations: [...committed, RELEASE_1], phase: 'all' });
    expect(
      await runDatabaseChecks(migrator, { manifest: [...RLS_MANIFEST, entry('old_items')] }),
    ).toEqual([]);

    const release2 = [...committed, RELEASE_1, RELEASE_2_PRE, RELEASE_2_POST];
    const manifest2 = [...RLS_MANIFEST, entry('new_items'), entry('old_items', true)];

    await runMigrations({ client: migrator, migrations: release2, phase: 'pre' });
    expect(await runDatabaseChecks(migrator, { manifest: manifest2 })).toEqual([]);

    await runMigrations({ client: migrator, migrations: release2, phase: 'post' });
    expect(await runDatabaseChecks(migrator, { manifest: manifest2 })).toEqual([]);
  });

  it('fails right after pre when a new table has no manifest entry', async () => {
    await migrator.query('CREATE SCHEMA credentials');
    await migrator.query('CREATE TABLE credentials.unlisted (id uuid PRIMARY KEY)');
    await migrator.query("COMMENT ON COLUMN credentials.unlisted.id IS 'class=internal'");
    try {
      expect(await runDatabaseChecks(migrator, { manifest: [] })).toContainEqual(
        expect.objectContaining({ check: 'manifest-missing', subject: 'credentials.unlisted' }),
      );
    } finally {
      await migrator.query('DROP SCHEMA credentials CASCADE');
    }
  });

  it('still applies every rule to a dropping table while it exists', async () => {
    await migrator.query('CREATE SCHEMA credentials');
    await migrator.query(
      'CREATE TABLE credentials.leaving (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id))',
    );
    await migrator.query("COMMENT ON COLUMN credentials.leaving.tenant_id IS 'class=internal'");
    await migrator.query("COMMENT ON COLUMN credentials.leaving.id IS 'class=internal'");
    const manifest: ManifestTable[] = [
      {
        table: 'credentials.leaving',
        kind: 'T',
        scopeColumns: ['tenant_id'],
        grants: {},
        dropping: true,
      },
      ...RLS_MANIFEST,
    ];
    try {
      const findings = await runDatabaseChecks(migrator, { manifest });

      expect(findings).toContainEqual(
        expect.objectContaining({ check: 'rls-not-forced', subject: 'credentials.leaving' }),
      );
      expect(findings).toContainEqual(
        expect.objectContaining({ check: 'rls-no-policy', subject: 'credentials.leaving' }),
      );
    } finally {
      await migrator.query('DROP SCHEMA credentials CASCADE');
    }
  });

  it('runs the role, grant and PUBLIC checks too', async () => {
    await migrator.query('CREATE SCHEMA credentials');
    await migrator.query('GRANT USAGE ON SCHEMA credentials TO PUBLIC');
    try {
      expect(await runDatabaseChecks(migrator, { manifest: [] })).toContainEqual(
        expect.objectContaining({ check: 'public-access', subject: 'credentials' }),
      );
    } finally {
      await migrator.query('DROP SCHEMA credentials');
    }
  });
});
