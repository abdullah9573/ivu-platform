import { checkMigrationSafety, type SafetyFinding } from './migration-safety.js';
import type { MigrationSource } from './migration-files.js';

function source(sql: string, overrides: Partial<MigrationSource> = {}): MigrationSource {
  return {
    relativePath: 'core/20261217000000_example.pre.sql',
    phase: 'pre',
    transactional: !/^\s*-- migration: no-transaction/.test(sql),
    sql,
    ...overrides,
  };
}

function rules(findings: readonly SafetyFinding[]): string[] {
  return findings.map((finding) => finding.rule).sort();
}

describe('checkMigrationSafety (D20, threat model PG-13, PG-1, PG-7)', () => {
  it('passes a plain additive pre-deploy migration', () => {
    const sql = [
      'CREATE TABLE core.examples (id uuid PRIMARY KEY);',
      'CREATE INDEX examples_id_idx ON core.examples (id);',
      "COMMENT ON COLUMN core.examples.id IS 'class=internal';",
    ].join('\n');

    expect(checkMigrationSafety(source(sql))).toEqual([]);
  });

  it.each([
    ['BYPASSRLS', 'ALTER ROLE app_api BYPASSRLS;', 'forbidden-bypassrls'],
    ['SUPERUSER', 'CREATE ROLE x SUPERUSER;', 'forbidden-superuser'],
    ['REPLICATION', 'CREATE ROLE x REPLICATION;', 'forbidden-replication'],
    ['NO FORCE', 'ALTER TABLE core.t NO FORCE ROW LEVEL SECURITY;', 'forbidden-no-force-rls'],
    ['DISABLE RLS', 'ALTER TABLE core.t DISABLE ROW LEVEL SECURITY;', 'forbidden-disable-rls'],
    [
      'ALTER DEFAULT PRIVILEGES',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT SELECT ON TABLES TO app_api;',
      'forbidden-default-privileges',
    ],
    ['rds_superuser', 'GRANT rds_superuser TO app_api;', 'forbidden-rds-superuser'],
    ['granting the migrator role', 'GRANT app_migrator TO app_api;', 'forbidden-grant-migrator'],
    ['a grant to PUBLIC', 'GRANT SELECT ON core.t TO PUBLIC;', 'forbidden-grant-to-public'],
    [
      'a grant to a quoted "public" in a role list',
      'GRANT SELECT ON core.t TO app_api, "public";',
      'forbidden-grant-to-public',
    ],
    [
      'a grant to PUBLIC later in a role list',
      'GRANT SELECT ON core.t TO app_api,\n  PUBLIC;',
      'forbidden-grant-to-public',
    ],
    [
      'the migrator later in a grantee list',
      'GRANT SELECT ON core.t TO app_api, app_migrator;',
      'forbidden-grant-migrator',
    ],
    [
      'a new role inside the migrator',
      'CREATE ROLE app_extra LOGIN IN ROLE app_migrator;',
      'forbidden-grant-migrator',
    ],
    [
      'a new role that the migrator joins',
      'CREATE ROLE fn_x NOLOGIN ROLE app_migrator;',
      'forbidden-grant-migrator',
    ],
    [
      'a role switch through set_config',
      "SELECT set_config('role', 'app_api', true);",
      'forbidden-set-role',
    ],
    [
      'a session switch through set_config',
      "SELECT set_config( 'session_authorization', 'app_api', false);",
      'forbidden-set-role',
    ],
    ['pg_read_all_data', 'GRANT pg_read_all_data TO app_reporting;', 'forbidden-builtin-role'],
    ['pg_write_all_data', 'GRANT pg_write_all_data TO app_worker;', 'forbidden-builtin-role'],
    ['pg_signal_backend', 'GRANT pg_signal_backend TO app_worker;', 'forbidden-builtin-role'],
    ['pg_maintain', 'GRANT pg_maintain TO app_worker;', 'forbidden-builtin-role'],
    [
      'pg_execute_server_program',
      'GRANT pg_execute_server_program TO app_api;',
      'forbidden-builtin-role',
    ],
    [
      'pg_create_subscription',
      'GRANT pg_create_subscription TO app_api;',
      'forbidden-builtin-role',
    ],
    ['pg_database_owner', 'GRANT pg_database_owner TO app_api;', 'forbidden-builtin-role'],
    ['pg_read_server_files', 'GRANT pg_read_server_files TO app_api;', 'forbidden-builtin-role'],
    ['pg_write_server_files', 'GRANT pg_write_server_files TO app_api;', 'forbidden-builtin-role'],
    [
      'CONCURRENTLY with IF NOT EXISTS (a retry would keep an invalid index)',
      '-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS t_a_idx ON core.t (a);',
      'forbidden-concurrent-if-not-exists',
    ],
    ['SET ROLE', 'SET ROLE app_api;', 'forbidden-set-role'],
    ['SET SESSION AUTHORIZATION', 'SET SESSION AUTHORIZATION app_api;', 'forbidden-set-role'],
    [
      'a FOR ALL policy',
      'CREATE POLICY p ON core.t FOR ALL TO app_api USING (true);',
      'forbidden-policy-for-all',
    ],
    [
      'a policy without a command',
      'CREATE POLICY p ON core.t TO app_api USING (true);',
      'forbidden-policy-without-command',
    ],
    [
      'a policy without a role',
      'CREATE POLICY p ON core.t FOR SELECT USING (true);',
      'forbidden-policy-without-role',
    ],
    [
      'transaction control',
      'BEGIN; CREATE TABLE core.t (id uuid); COMMIT;',
      'forbidden-transaction-control',
    ],
  ])('always refuses %s', (_label, sql, rule) => {
    expect(rules(checkMigrationSafety(source(sql)))).toContain(rule);
  });

  it('does not let an allowance switch off a forbidden rule', () => {
    const sql = [
      '-- migration-safety: allow GRANT -- reason: an attempt to hide a forbidden grant',
      'GRANT app_migrator TO app_api;',
    ].join('\n');

    expect(rules(checkMigrationSafety(source(sql)))).toContain('forbidden-grant-migrator');
  });

  it('scans inside DO blocks, where dynamic SQL could hide a role change', () => {
    const sql = [
      '-- migration-safety: allow DO_BLOCK -- reason: test fixture for the hidden-keyword scan',
      "DO $$ BEGIN EXECUTE 'ALTER ROLE app_api BYPASSRLS'; END $$;",
    ].join('\n');

    expect(rules(checkMigrationSafety(source(sql)))).toEqual(
      expect.arrayContaining(['forbidden-bypassrls', 'flag-alter-role']),
    );
  });

  it.each([
    ['pg_monitor', 'GRANT pg_monitor TO app_worker;'],
    ['pg_read_all_settings', 'GRANT pg_read_all_settings TO app_api;'],
    ['pg_read_all_stats', 'GRANT pg_read_all_stats TO app_api;'],
    ['pg_stat_scan_tables', 'GRANT pg_stat_scan_tables TO app_api;'],
    ['pg_checkpoint', 'GRANT pg_checkpoint TO app_worker;'],
    ['pg_use_reserved_connections', 'GRANT pg_use_reserved_connections TO app_api;'],
    ['a built-in role from a future PostgreSQL', 'GRANT pg_future_power TO app_api;'],
    ['a built-in role later in the role list', 'GRANT fn_x, "pg_monitor" TO app_api;'],
    ['CREATE ROLE ... IN ROLE', 'CREATE ROLE fn_x NOLOGIN IN ROLE pg_monitor;'],
    ['ALTER GROUP ... ADD USER', 'ALTER GROUP pg_monitor ADD USER app_api;'],
    [
      'a grant inside a DO block',
      "-- migration-safety: allow DO_BLOCK -- reason: unit test of the built-in role rule\nDO $$ BEGIN EXECUTE 'GRANT pg_monitor TO app_api'; END $$;",
    ],
  ])('refuses any built-in pg_* role (allowlist empty): %s', (_label, sql) => {
    expect(rules(checkMigrationSafety(source(sql)))).toContain('forbidden-builtin-role');
  });

  it('does not mistake pg_catalog names in a grant for a built-in role', () => {
    const sql = [
      '-- migration-safety: allow GRANT -- reason: unit test of the built-in role rule',
      'GRANT EXECUTE ON FUNCTION app.f(pg_catalog.uuid, pg_catalog.text) TO app_api;',
    ].join('\n');

    expect(checkMigrationSafety(source(sql))).toEqual([]);
  });

  it('does not mistake the public schema for a grant to PUBLIC', () => {
    const sql = [
      '-- migration-safety: allow GRANT -- reason: unit test of the PUBLIC rule',
      'GRANT SELECT ON public.t TO app_api;',
      'REVOKE ALL ON FUNCTION app.f() FROM PUBLIC;',
    ].join('\n');

    expect(checkMigrationSafety(source(sql))).toEqual([]);
  });

  it('ignores keywords inside comments', () => {
    const sql =
      '-- never BYPASSRLS, never NO FORCE ROW LEVEL SECURITY\nCREATE TABLE core.t (id uuid);';

    expect(checkMigrationSafety(source(sql))).toEqual([]);
  });

  it.each([
    ['DISABLE TRIGGER', 'ALTER TABLE core.t DISABLE TRIGGER t_guard;', 'flag-disable-trigger'],
    ['CREATE ROLE', 'CREATE ROLE fn_core_example NOLOGIN;', 'flag-create-role'],
    ['ALTER ROLE', "ALTER ROLE app_api SET statement_timeout = '5s';", 'flag-alter-role'],
    ['GRANT', 'GRANT SELECT ON core.t TO app_api;', 'flag-grant'],
    ['OWNER TO', 'ALTER TABLE core.t OWNER TO fn_core_example;', 'flag-owner-to'],
    ['a DO block', 'DO $$ BEGIN PERFORM 1; END $$;', 'flag-do-block'],
    [
      'SECURITY DEFINER',
      'CREATE FUNCTION core.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;',
      'flag-security-definer',
    ],
  ])('flags %s unless the file allows it with a reason', (_label, sql, rule) => {
    expect(rules(checkMigrationSafety(source(sql)))).toContain(rule);

    const flag = rule.replace('flag-', '').replace(/-/g, '_').toUpperCase();
    const allowed = `-- migration-safety: allow ${flag} -- reason: reviewed for the unit test\n${sql}`;
    expect(rules(checkMigrationSafety(source(allowed)))).not.toContain(rule);
  });

  it('refuses an allowance without a reason, with an unknown flag, or that is not used', () => {
    const sql = [
      '-- migration-safety: allow GRANT',
      '-- migration-safety: allow EVERYTHING -- reason: an unknown flag name here',
      '-- migration-safety: allow DO_BLOCK -- reason: nothing in this file needs it',
      'GRANT SELECT ON core.t TO app_api;',
    ].join('\n');

    expect(rules(checkMigrationSafety(source(sql)))).toEqual(
      expect.arrayContaining(['allowance-malformed', 'allowance-unknown-flag', 'allowance-unused']),
    );
  });

  it.each([
    ['DROP', 'DROP TABLE core.t;'],
    ['DROP COLUMN', 'ALTER TABLE core.t DROP COLUMN c;'],
    ['VALIDATE CONSTRAINT', 'ALTER TABLE core.t VALIDATE CONSTRAINT c_check;'],
    ['SET NOT NULL', 'ALTER TABLE core.t ALTER COLUMN c SET NOT NULL;'],
    ['RENAME', 'ALTER TABLE core.t RENAME COLUMN a TO b;'],
    ['a column type change', 'ALTER TABLE core.t ALTER COLUMN c TYPE bigint;'],
  ])('refuses %s in a pre-deploy migration (expand first, contract later)', (_label, sql) => {
    expect(rules(checkMigrationSafety(source(sql)))).toContain('pre-deploy-not-additive');
    expect(
      rules(
        checkMigrationSafety(source(sql, { phase: 'post', relativePath: 'core/2_x.post.sql' })),
      ),
    ).not.toContain('pre-deploy-not-additive');
  });

  it.each([
    ['CREATE TABLE', 'CREATE TABLE core.t (id uuid);'],
    ['ADD COLUMN', 'ALTER TABLE core.t ADD COLUMN c text;'],
  ])('refuses %s in a post-deploy migration', (_label, sql) => {
    expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
      'post-deploy-not-contracting',
    );
  });

  it.each([
    [
      'a foreign key',
      'ALTER TABLE core.t ADD CONSTRAINT t_fk FOREIGN KEY (a) REFERENCES core.u (id);',
    ],
    ['a check', 'ALTER TABLE core.t ADD CONSTRAINT t_check CHECK (a > 0);'],
    ['an unnamed foreign key', 'ALTER TABLE core.t ADD FOREIGN KEY (a) REFERENCES core.u (id);'],
  ])('requires NOT VALID when adding %s to an existing table', (_label, sql) => {
    expect(rules(checkMigrationSafety(source(sql)))).toContain('constraint-not-valid');
    expect(rules(checkMigrationSafety(source(sql.replace(';', ' NOT VALID;'))))).not.toContain(
      'constraint-not-valid',
    );
  });

  it('requires CONCURRENTLY for an index on a table this file did not create', () => {
    const sql = 'CREATE INDEX t_a_idx ON core.t (a);';

    expect(rules(checkMigrationSafety(source(sql)))).toContain('index-not-concurrent');
  });

  it('allows a plain index on the parent only (per-partition index procedure, D20)', () => {
    const sql = 'CREATE INDEX t_a_idx ON ONLY core.t (a);';

    expect(checkMigrationSafety(source(sql))).toEqual([]);
  });

  it('accepts a concurrent index only as the single statement of a no-transaction file', () => {
    const good = '-- migration: no-transaction\nCREATE INDEX CONCURRENTLY t_a_idx ON core.t (a);';
    const inTransaction = 'CREATE INDEX CONCURRENTLY t_a_idx ON core.t (a);';
    const twoStatements = `${good}\nCREATE INDEX CONCURRENTLY t_b_idx ON core.t (b);`;

    expect(checkMigrationSafety(source(good))).toEqual([]);
    expect(rules(checkMigrationSafety(source(inTransaction)))).toContain(
      'concurrently-needs-no-transaction',
    );
    expect(rules(checkMigrationSafety(source(twoStatements)))).toContain(
      'no-transaction-single-statement',
    );
  });

  it.each([
    ['CREATE INDEX CONCURRENTLY', 'CREATE INDEX CONCURRENTLY t_a_idx ON core.t (a);'],
    ['CREATE UNIQUE INDEX CONCURRENTLY', 'CREATE UNIQUE INDEX CONCURRENTLY t_a_key ON core.t (a);'],
    ['DROP INDEX CONCURRENTLY', 'DROP INDEX CONCURRENTLY core.t_a_idx;'],
    ['REINDEX INDEX CONCURRENTLY', 'REINDEX INDEX CONCURRENTLY core.t_a_idx;'],
    ['REINDEX (CONCURRENTLY) TABLE', 'REINDEX (CONCURRENTLY) TABLE core.t;'],
  ])('accepts %s as the statement of a no-transaction file', (_label, statement) => {
    const sql = `-- migration: no-transaction\n${statement}`;

    expect(
      rules(
        checkMigrationSafety(source(sql, { phase: statement.startsWith('DROP') ? 'post' : 'pre' })),
      ),
    ).not.toContain('no-transaction-not-concurrent-index');
  });

  it.each([
    ['ALTER TABLE', 'ALTER TABLE core.t ADD COLUMN c text;'],
    ['a plain CREATE INDEX', 'CREATE INDEX t_a_idx ON core.t (a);'],
    ['DROP INDEX without CONCURRENTLY', 'DROP INDEX core.t_a_idx;'],
    ['REINDEX without CONCURRENTLY', 'REINDEX INDEX core.t_a_idx;'],
    ['CREATE TABLE', 'CREATE TABLE core.t2 (id uuid);'],
  ])('refuses %s in a no-transaction file (review SEC-SF1)', (_label, statement) => {
    const sql = `-- migration: no-transaction\n${statement}`;

    expect(rules(checkMigrationSafety(source(sql)))).toContain(
      'no-transaction-not-concurrent-index',
    );
  });

  it('reports the file path with each finding', () => {
    const [finding] = checkMigrationSafety(source('SET ROLE app_api;'));

    expect(finding?.file).toBe('core/20261217000000_example.pre.sql');
  });

  describe('audit evidence and partition retention (threat model AUD-1, AUD-3; D10)', () => {
    it.each([
      ['ALTER TABLE', 'ALTER TABLE audit.events DROP COLUMN details;'],
      [
        'ALTER TABLE ... DETACH PARTITION',
        'ALTER TABLE audit.events DETACH PARTITION audit.events_p20261201;',
      ],
      ['ALTER COLUMN', 'ALTER TABLE audit.seals ALTER COLUMN seal_hash TYPE bytea;'],
      ['DROP TABLE', 'DROP TABLE audit.seals;'],
      ['DROP TABLE on a quoted partition', 'DROP TABLE IF EXISTS "audit".events_p20261201;'],
      ['TRUNCATE', 'TRUNCATE audit.events;'],
      ['DELETE FROM', 'DELETE FROM audit.chain_entries;'],
      ['UPDATE', 'UPDATE audit.sealer_state SET last_seq = 0;'],
      ['INSERT', "INSERT INTO audit.detail_schemas (action) VALUES ('x.y');"],
      ['COMMENT ON', "COMMENT ON TABLE audit.events IS 'x';"],
      ['REVOKE', 'REVOKE SELECT ON audit.events FROM app_audit_reader;'],
      ['GRANT', 'GRANT SELECT ON audit.events TO app_audit_reader;'],
      ['DROP SCHEMA', 'DROP SCHEMA audit CASCADE;'],
      ['DROP TRIGGER', 'DROP TRIGGER append_only_row ON audit.events;'],
      ['ALTER TRIGGER', 'ALTER TRIGGER append_only_row ON audit.events RENAME TO x;'],
      ['DROP POLICY', 'DROP POLICY events_select_reader ON audit.events;'],
      ['ALTER POLICY', 'ALTER POLICY events_select_reader ON audit.events USING (true);'],
      ['SET search_path with audit', 'SET search_path = audit, pg_catalog;'],
      ['dynamic SQL in a DO block', "DO $$ BEGIN EXECUTE 'DELETE FROM audit.events'; END $$;"],
    ])('flags %s on the audit schema', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['a quoted schema name', 'DELETE FROM "audit"."events";'],
      ['a quoted schema with doubled quotes nearby', 'DELETE FROM "audit"."ev""ents";'],
      ['a quoted name with spaces around the dot', 'TRUNCATE "audit" . "seals";'],
      ['a quoted DROP SCHEMA', 'DROP SCHEMA "audit" CASCADE;'],
      ['an unqualified DROP TRIGGER', 'DROP TRIGGER append_only_row ON events;'],
      ['an unqualified ALTER TRIGGER', 'ALTER TRIGGER append_only_row ON seals RENAME TO x;'],
      ['an unqualified DROP POLICY', 'DROP POLICY IF EXISTS events_insert_scoped ON events;'],
      ['an unqualified ALTER POLICY', 'ALTER POLICY p ON ONLY chain_entries USING (true);'],
      ['a quoted search_path entry', 'SET search_path = "audit", pg_catalog;'],
      ['a search_path from an expression', "SET LOCAL search_path TO current_setting('x');"],
      ['set_config of search_path with audit', "SELECT set_config('search_path', 'audit', true);"],
      [
        'set_config of search_path with a computed value',
        "SELECT pg_catalog.set_config('search_path', 'pg' || '_catalog', false);",
      ],
      ['a function search_path with audit', 'ALTER FUNCTION core.f() SET search_path = audit;'],
    ])('flags a bypass attempt: %s', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['a quoted schema glued to FROM', 'DELETE FROM"audit".events;'],
      ['a quoted schema glued to SCHEMA', 'DROP SCHEMA"audit" CASCADE;'],
      ['a quoted search_path entry glued to TO', 'SET search_path TO"audit";'],
    ])('flags %s (quotes cannot join tokens)', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['a read of pg_settings', "SELECT setting FROM pg_settings WHERE name = 'search_path';"],
      [
        'an update of pg_settings',
        "UPDATE pg_settings SET setting = 'audit' WHERE name = 'search_path';",
      ],
      ['set_config of another setting', "SELECT set_config('app.example', 'x', true);"],
      ['set_config with a computed name', "SELECT set_config('search' || '_path', 'core', true);"],
      ['RESET search_path', 'RESET search_path;'],
      ['SHOW search_path', 'SHOW search_path;'],
      ['current_setting of search_path', "SELECT current_setting('search_path');"],
      [
        'search_path inside dynamic SQL',
        "DO $$ BEGIN EXECUTE 'SET search_path = ' || 'audit'; END $$;",
      ],
    ])('fails closed on %s', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['DELETE', 'DELETE FROM events;'],
      ['UPDATE', "UPDATE seals SET kms_key_id = 'x';"],
      ['INSERT', "INSERT INTO events (action) VALUES ('x.y');"],
      ['TRUNCATE', 'TRUNCATE TABLE ONLY chain_entries;'],
    ])('flags unqualified %s in a file that changes search_path', (_label, statement) => {
      const sql = `SET search_path = core, pg_catalog;\n${statement}`;

      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['a DELETE inside a CTE', 'WITH gone AS (SELECT 1) DELETE FROM events;'],
      [
        'an INSERT after a CTE',
        'WITH x AS (SELECT 1) INSERT INTO seals SELECT * FROM core.examples;',
      ],
      ['a second target in a TRUNCATE list', 'TRUNCATE core.examples, chain_entries;'],
      ['a COPY into an unqualified table', "COPY events FROM '/tmp/example.csv';"],
      ['a MERGE', 'MERGE INTO seals USING core.examples e ON true WHEN MATCHED THEN DELETE;'],
    ])('flags %s in a file that changes search_path', (_label, statement) => {
      const sql = `SET search_path = core, pg_catalog;\n${statement}`;

      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['set_config later in a SELECT', "SELECT 1, set_config('search_path', 'core', true);"],
      ['SET search_path inside an ALTER', 'ALTER ROLE app_api SET search_path = core;'],
    ])('treats %s as a search_path change for later unqualified DML', (_label, change) => {
      const sql = `${change}\nDELETE FROM events;`;

      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'flag-audit-schema',
      );
    });

    it('passes qualified DML in a file that changes search_path to a plain list', () => {
      const sql = "SET search_path = core, pg_catalog;\nUPDATE core.examples SET name = 'x';";

      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).not.toContain(
        'flag-audit-schema',
      );
    });

    it('does not flag unqualified DML when the file never changes search_path', () => {
      expect(
        rules(checkMigrationSafety(source("UPDATE examples SET name = 'x';", { phase: 'post' }))),
      ).not.toContain('flag-audit-schema');
    });

    it.each([
      ['a Unicode-escaped identifier', 'DELETE FROM U&"\\0061udit".events;'],
      ['a lower-case Unicode-escaped identifier', 'DELETE FROM u&"\\0061udit".events;'],
      [
        'a Unicode-escaped string in dynamic SQL',
        "DO $$ BEGIN EXECUTE U&'DELETE FROM \\0061udit.events'; END $$;",
      ],
    ])('refuses %s outright', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toContain(
        'forbidden-unicode-escape',
      );
    });

    it.each([
      [
        'a plain function search_path',
        'ALTER FUNCTION core.f() SET search_path = pg_catalog, pg_temp;',
      ],
      ['a quoted plain search_path', 'SET search_path TO "core", \'pg_catalog\';'],
      [
        'a plain set_config of search_path',
        "SELECT set_config('search_path', 'core, pg_catalog', true);",
      ],
      ['a qualified DROP TRIGGER elsewhere', 'DROP TRIGGER t ON core.examples;'],
    ])('passes %s, which cannot reach the audit schema', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).not.toContain(
        'flag-audit-schema',
      );
    });

    it.each([
      ['ENABLE ROW LEVEL SECURITY', 'ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;'],
      ['FORCE ROW LEVEL SECURITY', 'ALTER TABLE ONLY audit.seals FORCE ROW LEVEL SECURITY;'],
    ])('passes %s without an allow line (it only makes the schema stricter)', (_label, sql) => {
      expect(checkMigrationSafety(source(sql))).toEqual([]);
    });

    it('passes when the file allows it with a reason', () => {
      const sql = [
        '-- migration-safety: allow AUDIT_SCHEMA -- reason: drops an archived, sealed partition after export',
        'ALTER TABLE audit.events DETACH PARTITION audit.events_p20200101;',
      ].join('\n');

      expect(rules(checkMigrationSafety(source(sql, { phase: 'post' })))).toEqual([]);
    });

    it('does not flag a statement on another schema', () => {
      expect(checkMigrationSafety(source('ALTER TABLE core.auditors ADD COLUMN x text;'))).toEqual(
        [],
      );
    });

    it.each([
      ['a retention update', "UPDATE partman.part_config SET retention = '1 month';"],
      ['a quoted reference', 'SELECT * FROM partman."part_config";'],
      ['the sub-partition config', 'DELETE FROM partman.part_config_sub;'],
    ])('flags any statement on pg_partman configuration: %s', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql)))).toContain('flag-partman-config');
    });

    it('does not flag enabling security on an audit table', () => {
      const sql = 'ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;';

      expect(checkMigrationSafety(source(sql))).toEqual([]);
    });
  });

  describe('trigger firing modes (threat model AUD-1)', () => {
    it.each([
      ['DISABLE TRIGGER', 'ALTER TABLE core.t DISABLE TRIGGER x;'],
      [
        'ENABLE REPLICA TRIGGER (fires only in replica mode)',
        'ALTER TABLE core.t ENABLE REPLICA TRIGGER x;',
      ],
      ['ENABLE ALWAYS TRIGGER', 'ALTER TABLE core.t ENABLE ALWAYS TRIGGER x;'],
      [
        'session_replication_role (skips ordinary triggers)',
        "SET session_replication_role = 'replica';",
      ],
    ])('flags %s', (_label, sql) => {
      expect(rules(checkMigrationSafety(source(sql)))).toContain('flag-disable-trigger');
    });
  });
});
