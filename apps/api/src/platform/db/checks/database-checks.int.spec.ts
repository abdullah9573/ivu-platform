import type pg from 'pg';
import { LOGIN_ROLES, LOGIN_ROLE_SETTINGS } from '../roles.js';
import { connect } from '../testing/test-database.js';
import {
  checkBuiltinRoleMemberships,
  checkPublicAccess,
  checkRefdataParentRegistration,
  checkSequenceGrants,
  checkUnmanagedObjects,
  findLongTransactions,
  checkColumnClassification,
  checkContextRoleSettings,
  checkDefaultPrivileges,
  checkFunctionGrants,
  checkFunctionOwnerRoles,
  checkLoginRoles,
  checkRlsManifest,
  checkSecurityDefinerFunctions,
  checkViews,
  findChildPartitionGrants,
  runDatabaseChecks,
  type CheckFinding,
} from './database-checks.js';
import { RLS_MANIFEST, type ManifestTable } from './rls-manifest.js';

function subjects(findings: readonly CheckFinding[], check: string): string[] {
  return findings
    .filter((finding) => finding.check === check)
    .map((finding) => finding.subject)
    .sort();
}

describe('database checks on the migrated database (D3, D17, D18; threat model PG-1, PG-2, PG-5, PG-7)', () => {
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator');
  });

  afterAll(async () => {
    await migrator.end();
  });

  it('finds no violation of any rule', async () => {
    expect(await runDatabaseChecks(migrator)).toEqual([]);
  });

  it('accepts a tenant-key exception only on its exact columns and on a table only the relay reads (D3, R2-N1)', async () => {
    const withEntry = (table: string, change: Partial<ManifestTable>): ManifestTable[] =>
      RLS_MANIFEST.map((entry) => (entry.table === table ? { ...entry, ...change } : entry));

    const wrongColumns = await checkRlsManifest(
      migrator,
      withEntry('core.outbox', {
        tenantKeyExceptions: [{ index: 'outbox_relay_idx', columns: ['writer_xid'] }],
      }),
    );
    expect(wrongColumns).toEqual([
      {
        check: 'tenant-key',
        subject: 'core.outbox',
        message: 'index outbox_relay_idx does not start with tenant_id',
      },
    ]);

    // status_history is readable by app roles: no exception may apply there.
    const readable = await checkRlsManifest(
      migrator,
      withEntry('core.status_history', {
        tenantKeyExceptions: [{ index: 'status_history_entity_idx', columns: ['entity_type'] }],
      }),
    );
    expect(subjects(readable, 'tenant-key-exception')).toEqual([
      'core.status_history',
      'core.status_history',
      'core.status_history',
    ]);
  });

  it.each(LOGIN_ROLES)(
    'lets %s log in without superuser, BYPASSRLS or ownership, with its server-side timeouts',
    async (role) => {
      const client = await connect(role);
      try {
        const { rows } = await client.query<{
          rolsuper: boolean;
          rolbypassrls: boolean;
          idle: string;
          statement: string;
          transaction: string;
          owns: boolean;
        }>(
          `SELECT r.rolsuper, r.rolbypassrls,
                  current_setting('idle_in_transaction_session_timeout') AS idle,
                  current_setting('statement_timeout') AS statement,
                  current_setting('transaction_timeout') AS transaction,
                  EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = r.oid) AS owns
             FROM pg_roles r WHERE r.rolname = current_user`,
        );

        expect(rows[0]).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          idle: '1min',
          statement: toPgDuration(LOGIN_ROLE_SETTINGS[role].statementTimeout),
          transaction: toPgDuration(LOGIN_ROLE_SETTINGS[role].transactionTimeout),
          owns: false,
        });
      } finally {
        await client.end();
      }
    },
  );

  it('refuses to let a login role create objects in the app schema', async () => {
    const client = await connect('app_api');
    try {
      await expect(client.query('CREATE TABLE app.probe (id int)')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.end();
    }
  });
});

function toPgDuration(seconds: string): string {
  const value = Number.parseInt(seconds, 10);
  return value % 60 === 0 ? `${value / 60}min` : `${value}s`;
}

describe('database checks catch violations (fixtures in a scratch database)', () => {
  let migrator: pg.Client;
  const fixtureLogin = `fixture_login_${process.pid}`;
  const fixtureOwner = `fixture_owner_${process.pid}`;
  const fixtureDefinerOwner = `fn_fixture_${process.pid}`;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_checks');
    await migrator.query(`
      CREATE SCHEMA core;
      CREATE SCHEMA sis;
      CREATE TABLE core.no_rls (id uuid PRIMARY KEY);
      COMMENT ON COLUMN core.no_rls.id IS 'class=internal';
      CREATE TABLE core.unlisted (id uuid PRIMARY KEY);
      COMMENT ON COLUMN core.unlisted.id IS 'class=internal';
      CREATE TABLE core.for_all (id uuid PRIMARY KEY, note text);
      COMMENT ON COLUMN core.for_all.id IS 'class=internal';
      ALTER TABLE core.for_all ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.for_all FORCE ROW LEVEL SECURITY;
      CREATE POLICY everything ON core.for_all FOR ALL TO app_api USING (true);
      CREATE POLICY no_role ON core.for_all FOR SELECT USING (true);
      GRANT SELECT, DELETE ON core.for_all TO app_api;
      CREATE TABLE core.reference (code text PRIMARY KEY);
      COMMENT ON COLUMN core.reference.code IS 'class=public';
      GRANT SELECT, INSERT ON core.reference TO app_api;
      CREATE TABLE sis.links (id uuid PRIMARY KEY);
      COMMENT ON COLUMN sis.links.id IS 'class=internal';
      ALTER TABLE sis.links ENABLE ROW LEVEL SECURITY;
      ALTER TABLE sis.links FORCE ROW LEVEL SECURITY;
      CREATE POLICY links_read ON sis.links FOR SELECT TO app_api USING (true);
      GRANT SELECT, INSERT ON sis.links TO app_api;
      CREATE TABLE core.events (id uuid NOT NULL, PRIMARY KEY (id)) PARTITION BY RANGE (id);
      COMMENT ON COLUMN core.events.id IS 'class=internal';
      ALTER TABLE core.events ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.events FORCE ROW LEVEL SECURITY;
      CREATE POLICY events_read ON core.events FOR SELECT TO app_api USING (true);
      GRANT SELECT ON core.events TO app_api;
      CREATE TABLE core.events_p0 PARTITION OF core.events
        FOR VALUES FROM ('00000000-0000-0000-0000-000000000000') TO ('ffffffff-ffff-ffff-ffff-ffffffffffff');
      GRANT SELECT ON core.events_p0 TO app_api;
      CREATE VIEW core.plain_view AS SELECT id FROM core.no_rls;
      CREATE VIEW core.invoker_view WITH (security_invoker = true) AS SELECT id FROM core.no_rls;
      CREATE FUNCTION core.bad_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT SELECT ON TABLES TO app_api;
      -- Column-level grants (stored in pg_attribute.attacl, not pg_class.relacl).
      GRANT UPDATE (note) ON core.for_all TO app_reporting;
      GRANT SELECT (code) ON core.reference TO app_reporting;
      GRANT INSERT (id) ON sis.links TO app_worker;
      CREATE TABLE core.logs (id uuid NOT NULL, PRIMARY KEY (id)) PARTITION BY RANGE (id);
      COMMENT ON COLUMN core.logs.id IS 'class=internal';
      ALTER TABLE core.logs ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.logs FORCE ROW LEVEL SECURITY;
      CREATE POLICY logs_read ON core.logs FOR SELECT TO app_api USING (true);
      GRANT SELECT ON core.logs TO app_api;
      CREATE TABLE core.logs_p0 PARTITION OF core.logs
        FOR VALUES FROM ('00000000-0000-0000-0000-000000000000') TO ('ffffffff-ffff-ffff-ffff-ffffffffffff');
      GRANT SELECT (id) ON core.logs_p0 TO app_api;
    `);
    // A definer function owned by a dedicated fn_* role that follows the rules.
    await migrator.query(`CREATE ROLE ${fixtureDefinerOwner} NOLOGIN`);
    await migrator.query(`GRANT ${fixtureDefinerOwner} TO app_migrator WITH SET TRUE`);
    await migrator.query(`GRANT USAGE, CREATE ON SCHEMA core TO ${fixtureDefinerOwner}`);
    await migrator.query(`
      CREATE FUNCTION core.good_definer() RETURNS int LANGUAGE sql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp AS $$ SELECT 1 $$;
      ALTER FUNCTION core.good_definer() OWNER TO ${fixtureDefinerOwner};
      REVOKE EXECUTE ON FUNCTION core.good_definer() FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION core.good_definer() TO app_api;
    `);
    // A login role that is a member of a table-owner role.
    await migrator.query(`CREATE ROLE ${fixtureOwner} NOLOGIN`);
    await migrator.query(`GRANT ${fixtureOwner} TO app_migrator WITH SET TRUE`);
    await migrator.query(`GRANT USAGE, CREATE ON SCHEMA core TO ${fixtureOwner}`);
    await migrator.query(`CREATE TABLE core.owned (id uuid PRIMARY KEY)`);
    await migrator.query(`ALTER TABLE core.owned OWNER TO ${fixtureOwner}`);
    await migrator.query(`CREATE ROLE ${fixtureLogin} LOGIN`);
    await migrator.query(`GRANT ${fixtureOwner} TO ${fixtureLogin}`);
  });

  afterAll(async () => {
    // Roles are cluster-wide: remove them so other test files never see them.
    await migrator.query('DROP SCHEMA core, sis CASCADE');
    await migrator.query(`DROP OWNED BY ${fixtureOwner}, ${fixtureDefinerOwner}`);
    await migrator.query(`DROP ROLE ${fixtureLogin}, ${fixtureOwner}, ${fixtureDefinerOwner}`);
    await migrator.end();
  });

  const manifest: ManifestTable[] = [
    { table: 'core.no_rls', kind: 'T', scopeColumns: ['tenant_id'], grants: {} },
    {
      table: 'core.for_all',
      kind: 'T',
      scopeColumns: ['tenant_id'],
      grants: { app_api: ['SELECT'] },
    },
    {
      table: 'core.reference',
      kind: 'R',
      scopeColumns: [],
      grants: { app_api: ['SELECT', 'INSERT'] },
      columnGrants: { app_reporting: { code: ['SELECT'] } },
    },
    { table: 'core.logs', kind: 'T', scopeColumns: ['tenant_id'], grants: { app_api: ['SELECT'] } },
    {
      table: 'sis.links',
      kind: 'S',
      scopeColumns: ['student_id'],
      scopeDefining: { functionOwner: 'fn_fixture_links' },
      grants: { app_api: ['SELECT', 'INSERT'] },
    },
    {
      table: 'core.events',
      kind: 'T',
      scopeColumns: ['tenant_id'],
      grants: { app_api: ['SELECT'] },
    },
    { table: 'core.owned', kind: 'G', scopeColumns: [], grants: {} },
    { table: 'core.gone', kind: 'G', scopeColumns: [], grants: {} },
  ];

  it('fails a table that is not in the manifest, and a manifest entry without a table', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(subjects(findings, 'manifest-missing')).toEqual(['core.unlisted']);
    expect(subjects(findings, 'manifest-stale')).toEqual(['core.gone']);
  });

  it('fails a tenant table without RLS and FORCE, or without a policy', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(subjects(findings, 'rls-not-forced')).toEqual(['core.no_rls']);
    expect(subjects(findings, 'rls-no-policy')).toEqual(['core.no_rls']);
  });

  it('fails a FOR ALL policy and a policy without a TO role', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(subjects(findings, 'policy-for-all')).toEqual(['core.for_all']);
    expect(subjects(findings, 'policy-without-role')).toEqual(['core.for_all']);
  });

  it('fails a grant the manifest does not list', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(findings).toContainEqual(
      expect.objectContaining({
        check: 'grant-not-in-manifest',
        subject: 'core.for_all',
        message: expect.stringContaining('app_api has DELETE'),
      }),
    );
  });

  it('fails a write grant on a reference table to anyone but app_refdata_sync', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(subjects(findings, 'reference-write-grant')).toEqual(['core.reference']);
  });

  it('fails a write grant on a scope-defining table to anyone but its function owner', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(subjects(findings, 'scope-defining-write-grant')).toContain('sis.links');
  });

  it('fails a grant on a child partition (the parent RLS does not apply there)', async () => {
    const findings = await findChildPartitionGrants(migrator);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: 'core.events_p0',
          message: expect.stringContaining('app_api'),
        }),
      ]),
    );
  });

  it('fails a column-level grant on a child partition, never allowed', async () => {
    const findings = await findChildPartitionGrants(migrator);

    expect(findings).toContainEqual(
      expect.objectContaining({
        subject: 'core.logs_p0',
        message: 'app_api has SELECT on column id of a child partition',
      }),
    );
  });

  it('fails a column-level grant the manifest does not list, and passes a listed one', async () => {
    const findings = await checkRlsManifest(migrator, manifest);
    const columnFindings = findings.filter(
      (finding) => finding.check === 'column-grant-not-in-manifest',
    );

    expect(columnFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: 'core.for_all',
          message: expect.stringContaining('app_reporting has UPDATE on column note'),
        }),
        expect.objectContaining({
          subject: 'sis.links',
          message: expect.stringContaining('app_worker has INSERT on column id'),
        }),
      ]),
    );
    expect(columnFindings).toHaveLength(2);
    expect(findings.filter((finding) => finding.subject === 'core.reference')).not.toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('app_reporting') }),
    );
  });

  it('applies the scope-defining write rule to column-level grants too', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(findings).toContainEqual(
      expect.objectContaining({
        check: 'scope-defining-write-grant',
        subject: 'sis.links',
        message: expect.stringContaining('app_worker has INSERT on column id'),
      }),
    );
  });

  it('fails a view without security_invoker and passes one with it', async () => {
    expect(subjects(await checkViews(migrator), 'view-security-invoker')).toEqual([
      'core.plain_view',
    ]);
  });

  it('fails a definer function that breaks the D3 rules and passes one that follows them', async () => {
    const findings = await checkSecurityDefinerFunctions(migrator);
    const bad = findings.filter((finding) => finding.subject === 'core.bad_definer()');

    expect(bad.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('not a dedicated fn_* role'),
        expect.stringContaining('can log in'),
        expect.stringContaining('owns tables'),
        expect.stringContaining('search_path'),
        expect.stringContaining('PUBLIC can execute'),
      ]),
    );
    expect(findings.filter((finding) => finding.subject === 'core.good_definer()')).toEqual([]);
  });

  it('fails a column without a classification comment', async () => {
    expect(subjects(await checkColumnClassification(migrator), 'column-classification')).toEqual([
      'core.for_all.note',
      'core.owned.id',
    ]);
  });

  it('fails default privileges that grant to another role', async () => {
    expect(await checkDefaultPrivileges(migrator)).toEqual([
      expect.objectContaining({ message: expect.stringContaining('app_api') }),
    ]);
  });

  it('fails a login role that is a member of a table-owner role, and a missing role', async () => {
    const findings = await checkLoginRoles(migrator, [fixtureLogin, 'app_missing_role'], {});

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: fixtureLogin,
          message: expect.stringContaining(`member of ${fixtureOwner}`),
        }),
        expect.objectContaining({ subject: 'app_missing_role', message: 'login role is missing' }),
      ]),
    );
  });
});

describe('database checks added after review (S2, D1, D5, D6, D7, N5)', () => {
  let migrator: pg.Client;
  const plainGroup = `fixture_plain_${process.pid}`;
  const memberLogin = `fixture_member_${process.pid}`;
  const creatorLogin = `fixture_creator_${process.pid}`;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_checks');
    await migrator.query(`
      CREATE SCHEMA core;
      CREATE SCHEMA sis;
      CREATE SCHEMA assessment;
      -- T: tenant_id not first in the primary key or in an index.
      CREATE TABLE core.leads (id uuid NOT NULL, tenant_id uuid NOT NULL, PRIMARY KEY (id));
      CREATE INDEX leads_id_idx ON core.leads (id, tenant_id);
      CREATE TABLE core.good_leads (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
      CREATE INDEX good_leads_idx ON core.good_leads (tenant_id, id);
      -- S: no index leading with student_id.
      CREATE TABLE sis.results (id uuid PRIMARY KEY, student_id uuid NOT NULL);
      -- G: personal data in a global table.
      CREATE TABLE sis.sections (id uuid PRIMARY KEY, teacher_email text);
      COMMENT ON COLUMN sis.sections.id IS 'class=internal';
      COMMENT ON COLUMN sis.sections.teacher_email IS 'class=pii';
      -- Gx: exam content granted to app_api.
      CREATE TABLE assessment.items (id uuid PRIMARY KEY);
      GRANT SELECT ON assessment.items TO app_api;
      -- Gr: an app role with a write policy on a registry.
      CREATE TABLE core.tenants (id uuid PRIMARY KEY);
      ALTER TABLE core.tenants ENABLE ROW LEVEL SECURITY;
      ALTER TABLE core.tenants FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenants_read ON core.tenants FOR SELECT TO app_api USING (true);
      CREATE POLICY tenants_write ON core.tenants FOR UPDATE TO app_api USING (true);
      GRANT SELECT, UPDATE ON core.tenants TO app_api;
      -- Sequences: a grant not in the manifest.
      CREATE SEQUENCE core.numbers;
      GRANT USAGE ON SEQUENCE core.numbers TO app_api;
      -- PUBLIC on a managed schema and on a managed function.
      GRANT USAGE ON SCHEMA sis TO PUBLIC;
      CREATE FUNCTION core.open_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
      -- Objects in an unmanaged schema.
      CREATE TABLE public.stray (id int);
      CREATE FUNCTION public.stray_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
    `);
    await migrator.query(`CREATE ROLE ${plainGroup} NOLOGIN`);
    await migrator.query(`CREATE ROLE ${memberLogin} LOGIN`);
    await migrator.query(`GRANT ${plainGroup} TO ${memberLogin}`);
    await migrator.query(`CREATE ROLE ${creatorLogin} LOGIN`);
    await migrator.query(`GRANT CREATE ON SCHEMA core TO ${creatorLogin}`);
  });

  afterAll(async () => {
    await migrator.query('DROP SCHEMA core, sis, assessment CASCADE');
    await migrator.query('DROP TABLE public.stray');
    await migrator.query('DROP FUNCTION public.stray_fn()');
    await migrator.query(`DROP ROLE ${memberLogin}, ${creatorLogin}, ${plainGroup}`);
    await migrator.end();
  });

  const manifest: ManifestTable[] = [
    { table: 'core.leads', kind: 'T', scopeColumns: ['tenant_id'], grants: {} },
    { table: 'core.good_leads', kind: 'T', scopeColumns: ['tenant_id'], grants: {} },
    { table: 'sis.results', kind: 'S', scopeColumns: ['student_id', 'section_id'], grants: {} },
    { table: 'sis.sections', kind: 'G', scopeColumns: [], grants: {} },
    { table: 'assessment.items', kind: 'Gx', scopeColumns: [], grants: { app_api: ['SELECT'] } },
    {
      table: 'core.tenants',
      kind: 'Gr',
      scopeColumns: ['id'],
      grants: { app_api: ['SELECT', 'UPDATE'] },
    },
  ];

  function messages(findings: readonly CheckFinding[], check: string, subject: string): string[] {
    return findings
      .filter((finding) => finding.check === check && finding.subject === subject)
      .map((finding) => finding.message);
  }

  it('fails a tenant table whose primary key or an index does not lead with tenant_id (D3)', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'tenant-key', 'core.leads')).toEqual([
      'primary key leads_pkey does not start with tenant_id',
      'index leads_id_idx does not start with tenant_id',
    ]);
    expect(messages(findings, 'tenant-key', 'core.good_leads')).toEqual([]);
  });

  it('fails a student-keyed table without an index leading with student_id (D2)', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'student-key', 'sis.results')).toEqual([
      'no index starts with student_id',
    ]);
  });

  it('fails a scope column the table does not have', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'scope-columns', 'sis.results')).toEqual([
      'scope column section_id does not exist',
    ]);
  });

  it('fails a global (G) table with a pii, sensitive or exam_content column (D2)', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'global-personal-data', 'sis.sections')).toEqual([
      'column teacher_email is classified pii',
    ]);
  });

  it('fails exam content (Gx) granted to a role that must never read it (D2, AI-TEACH-08)', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'exam-content-grant', 'assessment.items')).toEqual([
      'app_api has SELECT on restricted exam content',
    ]);
  });

  it('fails a write policy for an app role on a registry (Gr) table (D2)', async () => {
    const findings = await checkRlsManifest(migrator, manifest);

    expect(messages(findings, 'registry-write-policy', 'core.tenants')).toEqual([
      'policy tenants_write gives app_api UPDATE; app roles only read a registry',
    ]);
  });

  it('fails a grant on a sequence that the manifest does not list (N5)', async () => {
    expect(await checkSequenceGrants(migrator, {})).toContainEqual(
      expect.objectContaining({
        subject: 'core.numbers',
        message: 'app_api has USAGE on a sequence',
      }),
    );
    expect(await checkSequenceGrants(migrator, { 'core.numbers': { app_api: ['USAGE'] } })).toEqual(
      [],
    );
  });

  it('fails a reference parent that a child-row check looks up without its own register trigger (task 1, P-xmin)', async () => {
    await migrator.query(`
      CREATE SCHEMA credentials;
      CREATE TABLE credentials.parents (id uuid PRIMARY KEY);
      CREATE FUNCTION credentials.refuse_late_child_row() RETURNS trigger
        LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM credentials.refdata_parent_is_new('credentials.parents', NEW.parent_id);
        RETURN NEW;
      END
      $$;
      CREATE FUNCTION credentials.refdata_register_parent() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;`);
    try {
      expect(await checkRefdataParentRegistration(migrator)).toEqual([
        expect.objectContaining({
          check: 'refdata-parent-trigger',
          subject: 'credentials.parents',
        }),
      ]);

      await migrator.query(`
        CREATE TRIGGER refdata_register_parent AFTER INSERT ON credentials.parents
          FOR EACH ROW EXECUTE FUNCTION credentials.refdata_register_parent();`);
      expect(await checkRefdataParentRegistration(migrator)).toEqual([]);

      await migrator.query(
        'ALTER TABLE credentials.parents DISABLE TRIGGER refdata_register_parent',
      );
      expect(await checkRefdataParentRegistration(migrator)).toHaveLength(1);

      // A WHEN clause can skip rows, so the trigger does not count.
      await migrator.query(`
        DROP TRIGGER refdata_register_parent ON credentials.parents;
        CREATE TRIGGER refdata_register_parent AFTER INSERT ON credentials.parents
          FOR EACH ROW WHEN (false) EXECUTE FUNCTION credentials.refdata_register_parent();`);
      expect(await checkRefdataParentRegistration(migrator)).toHaveLength(1);

      // A statement-level trigger never sees the rows (N4).
      await migrator.query(`
        DROP TRIGGER refdata_register_parent ON credentials.parents;
        CREATE TRIGGER refdata_register_parent AFTER INSERT ON credentials.parents
          FOR EACH STATEMENT EXECUTE FUNCTION credentials.refdata_register_parent();`);
      expect(await checkRefdataParentRegistration(migrator)).toHaveLength(1);

      // A lookup the check cannot parse is reported, not skipped (N3).
      await migrator.query(`
        CREATE OR REPLACE FUNCTION credentials.refuse_late_child_row() RETURNS trigger
          LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM credentials.refdata_parent_is_new(TG_ARGV[0], NEW.parent_id);
          PERFORM credentials.REFDATA_PARENT_IS_NEW('credentials.parents', NEW.parent_id);
          RETURN NEW;
        END
        $$;`);
      expect(await checkRefdataParentRegistration(migrator)).toEqual([
        expect.objectContaining({
          subject: 'credentials.refuse_late_child_row()',
          message: expect.stringContaining('2 refdata_parent_is_new() call(s)'),
        }),
      ]);
    } finally {
      await migrator.query('DROP SCHEMA credentials CASCADE');
    }
  });

  it('reads the real child-row functions: every parent is registered, and a disabled real trigger is found', async () => {
    const real = await connect('app_migrator');
    try {
      expect(await checkRefdataParentRegistration(real)).toEqual([]);

      await real.query('BEGIN');
      try {
        await real.query(
          'ALTER TABLE compliance.program_authorizations DISABLE TRIGGER refdata_register_parent',
        );
        expect(await checkRefdataParentRegistration(real)).toEqual([
          expect.objectContaining({ subject: 'compliance.program_authorizations' }),
        ]);
      } finally {
        await real.query('ROLLBACK');
      }
    } finally {
      await real.end();
    }
  });

  it('fails PUBLIC access to a managed schema or function (D7)', async () => {
    const findings = await checkPublicAccess(migrator);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: 'sis', message: 'PUBLIC has USAGE on the schema' }),
        expect.objectContaining({ subject: 'core.open_fn()', message: 'PUBLIC can execute it' }),
      ]),
    );
  });

  it('fails objects in an unmanaged schema, but not extension members (D1)', async () => {
    const findings = await checkUnmanagedObjects(migrator);

    expect(findings.map((finding) => finding.subject).sort()).toEqual([
      'public.stray',
      'public.stray_fn()',
    ]);
  });

  it('fails a login role with any membership, or with CREATE or TEMPORARY rights (S2)', async () => {
    const findings = await checkLoginRoles(migrator, [memberLogin, creatorLogin], {});

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: memberLogin,
          message: `is a member of ${plainGroup}`,
        }),
        expect.objectContaining({ subject: creatorLogin, message: 'has CREATE on schema core' }),
        // Scratch databases keep the default PUBLIC TEMPORARY right.
        expect.objectContaining({
          subject: creatorLogin,
          message: 'has TEMPORARY on the database',
        }),
      ]),
    );
  });

  it('reports a transaction open longer than the threshold (D6, threat model PG-11)', async () => {
    const holder = await connect('app_migrator', 'scratch_checks');
    try {
      await holder.query('BEGIN');
      const { rows } = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid, pg_current_xact_id()',
      );
      const pid = rows[0]!.pid;

      const long = await findLongTransactions(migrator, 0);
      expect(long).toContainEqual(
        expect.objectContaining({ check: 'long-transaction', subject: `pid ${pid}` }),
      );
      const none = await findLongTransactions(migrator, 3_600_000);
      expect(none.filter((finding) => finding.subject === `pid ${pid}`)).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  });
});

describe('built-in role memberships of every app_* and fn_* role (review follow-up)', () => {
  // Only the superuser can grant a pg_* role, so the global setup creates
  // these fixtures: fixture_builtin_holder (NOLOGIN, member of pg_monitor)
  // and fixture_builtin_login (LOGIN, member of the holder). Their names sit
  // outside app_* / fn_*, so the checks on the real roles never see them.
  let migrator: pg.Client;

  beforeAll(async () => {
    migrator = await connect('app_migrator');
  });

  afterAll(async () => {
    await migrator.end();
  });

  it('finds no built-in role membership on the real app_* and fn_* roles', async () => {
    expect(await checkBuiltinRoleMemberships(migrator)).toEqual([]);
  });

  it('fails a NOLOGIN role that holds a pg_* role, and a login that inherits it', async () => {
    const findings = await checkBuiltinRoleMemberships(migrator, '^fixture_builtin_');
    const pairs = findings.map(
      (finding) => `${finding.subject} -> ${finding.message.split(' ').pop()}`,
    );

    // pg_monitor itself holds pg_read_all_settings, pg_read_all_stats and
    // pg_stat_scan_tables, so both roles reach those too.
    for (const role of ['fixture_builtin_holder', 'fixture_builtin_login']) {
      for (const builtin of [
        'pg_monitor',
        'pg_read_all_settings',
        'pg_read_all_stats',
        'pg_stat_scan_tables',
      ]) {
        expect(pairs).toContain(`${role} -> ${builtin}`);
      }
    }
    expect(findings.every((finding) => finding.check === 'builtin-role-membership')).toBe(true);
  });
});

describe('function owners, function grants and context settings (task 8 review)', () => {
  let migrator: pg.Client;
  const owner = `fixture_fn_owner_${process.pid}`;
  const intruder = `fixture_intruder_${process.pid}`;

  beforeAll(async () => {
    migrator = await connect('app_migrator', 'scratch_checks');
    await migrator.query(`
      CREATE SCHEMA finance;
      CREATE FUNCTION finance.listed(p integer) RETURNS integer LANGUAGE sql RETURN p;
      REVOKE ALL ON FUNCTION finance.listed(integer) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION finance.listed(integer) TO app_api, app_worker;
      CREATE FUNCTION finance.unlisted() RETURNS integer LANGUAGE sql RETURN 1;
      REVOKE ALL ON FUNCTION finance.unlisted() FROM PUBLIC;
    `);
    await migrator.query(`CREATE ROLE ${owner} NOLOGIN`);
    await migrator.query(`CREATE ROLE ${intruder} LOGIN`);
    await migrator.query(`GRANT ${owner} TO ${intruder}`);
  });

  afterAll(async () => {
    await migrator.query('DROP SCHEMA finance CASCADE');
    await migrator.query(`DROP ROLE ${intruder}, ${owner}`);
    await migrator.end();
  });

  it('fails any member of an fn_* owner role except app_migrator (AUTO-1)', async () => {
    const findings = await checkFunctionOwnerRoles(migrator, `^${owner}$`);

    expect(findings).toEqual([
      {
        check: 'function-owner',
        subject: owner,
        message: `has member ${intruder}; no role may act as a function owner`,
      },
    ]);
  });

  it('passes the real fn_* roles of the migrated database', async () => {
    const real = await connect('app_migrator');
    try {
      expect(await checkFunctionOwnerRoles(real)).toEqual([]);
    } finally {
      await real.end();
    }
  });

  it('fails an EXECUTE grant or a function the manifest does not list, and a stale entry (SF-2)', async () => {
    const findings = await checkFunctionGrants(
      migrator,
      { 'finance.listed(integer)': ['app_api'], 'finance.gone()': [] },
      ['finance'],
    );

    expect(findings).toEqual(
      expect.arrayContaining([
        {
          check: 'function-grant-not-in-manifest',
          subject: 'finance.listed(integer)',
          message: 'app_worker has EXECUTE, which the manifest does not list',
        },
        {
          check: 'function-manifest-missing',
          subject: 'finance.unlisted()',
          message: 'function is not listed in FUNCTION_GRANTS',
        },
        {
          check: 'function-manifest-stale',
          subject: 'finance.gone()',
          message: 'listed in FUNCTION_GRANTS but not in the database',
        },
      ]),
    );
    expect(findings).toHaveLength(3);
  });

  it('accepts a missing post-deploy function only right after the pre phase, and checks it once it exists (D20, S9)', async () => {
    const grants = {
      'finance.listed(integer)': ['app_api', 'app_worker'],
      'finance.unlisted()': [],
      'finance.gone()': [],
    };
    const afterPre = await checkFunctionGrants(
      migrator,
      grants,
      ['finance'],
      ['finance.gone()'],
      'pre',
    );
    expect(afterPre).toEqual([]);

    for (const phase of ['post', 'all', undefined] as const) {
      expect(
        await checkFunctionGrants(migrator, grants, ['finance'], ['finance.gone()'], phase),
      ).toEqual([
        {
          check: 'function-manifest-stale',
          subject: 'finance.gone()',
          message: 'listed in FUNCTION_GRANTS but not in the database',
        },
      ]);
    }

    const present = await checkFunctionGrants(
      migrator,
      { 'finance.listed(integer)': ['app_api'], 'finance.unlisted()': [] },
      ['finance'],
      ['finance.listed(integer)'],
      'pre',
    );
    expect(present).toEqual([
      {
        check: 'function-grant-not-in-manifest',
        subject: 'finance.listed(integer)',
        message: 'app_worker has EXECUTE, which the manifest does not list',
      },
    ]);
  });

  it('fails a stored role or database setting for an app.* context key (SEC-N5)', async () => {
    // Only a superuser can store one: app_migrator is refused.
    await expect(
      migrator.query(`ALTER DATABASE scratch_checks SET app.scope_all = 'on'`),
    ).rejects.toThrow(/permission denied to set parameter/);
    // The global setup planted one for a fixture role in this database.
    expect(await checkContextRoleSettings(migrator)).toEqual([
      {
        check: 'context-setting',
        subject: 'role fixture_builtin_holder in database scratch_checks',
        message: 'stores app.scope_all; the tenant context is only ever transaction-local (D21)',
      },
    ]);
    const real = await connect('app_migrator');
    try {
      expect(await checkContextRoleSettings(real)).toEqual([]);
    } finally {
      await real.end();
    }
  });
});
