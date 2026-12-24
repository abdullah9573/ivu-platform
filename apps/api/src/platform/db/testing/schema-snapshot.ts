import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { loadRefdata } from '../../refdata/refdata-files.js';
import { applyRefdata } from '../../refdata/refdata-sync.js';
import { retryConnectionOpening, TEST_CONNECTION_TIMEOUT_MS } from './connection-retry.js';
import { execAsSuperuser, psqlAsSuperuser, type SuperuserShell } from './postgres-container.js';

// Steps the integration-test global setup takes on both of its paths: the
// fresh Testcontainers PostgreSQL (CI and the default) and the shared local
// server (IVU_TEST_SHARED=1, owner decision 2026-12-24). Keeping them in one
// place keeps both paths producing the same schema snapshot and data.

/** Normalizes `pg_dump --schema-only` output so it is stable between runs. */
export function normalizeSchemaDump(dump: string): string {
  // Drop the entries of pg_partman's own objects (grants from
  // docker/postgres/init, not from our migrations); `--exclude-schema` does
  // not drop the ACL entries of extension members.
  // Also drop pg_partman's child partitions (`<table>_pYYYYMMDD`): which
  // months exist depends on the day the tests run. The audit tests check that
  // they exist, are guarded and hold no grants (D10).
  const entries = dump
    .split(/(?=^--\n-- Name: )/m)
    .filter((entry) => !/^--\n-- Name: [^\n]*; Schema: partman;/.test(entry))
    .filter((entry) => !/^--\n-- Name: [^\n;]*\b[a-z0-9_]+_p\d{8}(?!\d)/.test(entry));
  return `${entries
    .join('')
    .split('\n')
    // pg_dump 18 adds \restrict lines with a random key on every run.
    .filter((line) => !/^\\(?:un)?restrict\b/.test(line))
    .filter((line) => !/^-- Dumped (?:from|by) /.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`;
}

const ROLES_SUMMARY_SQL = `
SELECT r.rolname || ' ' || concat_ws(' ',
         CASE WHEN r.rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END,
         CASE WHEN r.rolsuper THEN 'SUPERUSER' END,
         CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
         CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,
         CASE WHEN r.rolreplication THEN 'REPLICATION' END,
         CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END,
         CASE WHEN NOT r.rolinherit THEN 'NOINHERIT' END)
       || coalesce(' SET ' || array_to_string(
            (SELECT array_agg(s ORDER BY s) FROM unnest(d.setconfig) s), ', '), '')
       || coalesce(' MEMBER OF ' || (
            SELECT string_agg(g.rolname || ' [' || concat_ws(',',
                     CASE WHEN m.admin_option THEN 'admin' END,
                     CASE WHEN m.inherit_option THEN 'inherit' END,
                     CASE WHEN m.set_option THEN 'set' END) || ']', ', '
                     ORDER BY g.rolname, m.admin_option DESC, m.inherit_option, m.set_option)
              FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
             WHERE m.member = r.oid), '')
  FROM pg_roles r
  LEFT JOIN pg_db_role_setting d ON d.setrole = r.oid AND d.setdatabase = 0
 WHERE r.rolname ~ '^(app|fn)_'
 ORDER BY r.rolname`;

/** One line per app_* and fn_* role: attributes, settings and memberships. */
export async function rolesSummary(shell: SuperuserShell, database: string): Promise<string> {
  return psqlAsSuperuser(shell, database, ROLES_SUMMARY_SQL);
}

/**
 * The schema snapshot of a migrated database: its normalized schema dump
 * plus the cluster's app_* and fn_* roles (roles are not part of pg_dump).
 */
export async function takeSchemaSnapshot(shell: SuperuserShell, database: string): Promise<string> {
  const dump = await execAsSuperuser(shell, [
    'pg_dump',
    '--schema-only',
    '--no-tablespaces',
    // pg_partman's own objects and grants come from docker/postgres/init, not
    // from our migrations; the CREATE EXTENSION line stays in the dump.
    '--exclude-schema=partman',
    '-U',
    'postgres',
    '-d',
    database,
  ]);
  return normalizeSchemaDump(dump) + rolesSection(await rolesSummary(shell, database));
}

const ROLES_HEADER = '\n--\n-- Cluster roles (not part of pg_dump), app_* and fn_* only\n--\n\n';

/** The roles part of the schema snapshot, from a roles summary. */
export function rolesSection(summary: string): string {
  return (
    ROLES_HEADER +
    summary
      .trim()
      .split('\n')
      .map((line) => `-- ${line}`)
      .join('\n') +
    '\n'
  );
}

/** The roles part of a schema snapshot ('' when it has none). */
export function snapshotRolesSection(snapshot: string): string {
  const start = snapshot.indexOf(ROLES_HEADER);
  return start === -1 ? '' : snapshot.slice(start);
}

/** The committed snapshot that migrations.int.spec.ts compares against ('' when missing). */
export async function readCommittedSnapshot(): Promise<string> {
  return readFile(new URL('../../../../db/schema.snapshot.sql', import.meta.url), 'utf8').catch(
    () => '',
  );
}

const POLICY_ROLES =
  /^(CREATE POLICY \S+ ON \S+ .*?TO )([a-z0-9_]+(?:, [a-z0-9_]+)*)((?: USING| WITH CHECK).*|;)$/;

function sortedRoles(roles: string): string {
  return roles.split(', ').sort().join(', ');
}

/**
 * Shared local server only: lists each policy's roles in the order of the
 * committed snapshot when they are the same set of roles. pg_dump lists
 * them in the physical order of the cluster-wide pg_authid table, which a
 * fresh server always lays out the same way but a long-lived shared one
 * does not (tests create and drop roles there). Any other difference,
 * including a changed set of roles, still fails the snapshot test.
 */
export function alignPolicyRoleOrder(received: string, committed: string): string {
  const committedRoles = new Map<string, string>();
  for (const line of committed.split('\n')) {
    const match = POLICY_ROLES.exec(line);
    if (match) committedRoles.set(`${match[1]}|${match[3]}`, match[2]!);
  }
  return received
    .split('\n')
    .map((line) => {
      const match = POLICY_ROLES.exec(line);
      if (!match) return line;
      const roles = committedRoles.get(`${match[1]}|${match[3]}`);
      if (roles === undefined || sortedRoles(roles) !== sortedRoles(match[2]!)) return line;
      return `${match[1]}${roles}${match[3]}`;
    })
    .join('\n');
}

/** Where to apply the reference data, as app_refdata_sync. */
export interface RefdataTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly loginPassword: string;
}

/**
 * Applies the committed reference data as app_refdata_sync, as a deploy does
 * after migrations (Milestone 1 task 1), with the fake test rows of
 * refdata/fixtures/ (test only, fix round 1 D2).
 */
export async function applyCommittedRefdata(target: RefdataTarget): Promise<void> {
  const refdataPool = new pg.Pool({
    host: target.host,
    port: target.port,
    database: target.database,
    user: 'app_refdata_sync',
    password: target.loginPassword,
    max: 2,
    connectionTimeoutMillis: TEST_CONNECTION_TIMEOUT_MS,
  });
  retryConnectionOpening(refdataPool);
  try {
    await applyRefdata(refdataPool, await loadRefdata({ fixtures: { nodeEnv: 'test' } }));
  } finally {
    await refdataPool.end();
  }
}
