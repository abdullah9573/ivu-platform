import {
  ALLOWED_BUILTIN_ROLES,
  LOGIN_ROLE_SETTINGS,
  LOGIN_ROLES,
  MIGRATOR_ROLE,
} from '../roles.js';
import { MANAGED_SCHEMAS } from '../schemas.js';
import {
  FUNCTION_GRANTS,
  KINDS_WITHOUT_RLS,
  RLS_MANIFEST,
  SEQUENCE_GRANTS,
  type ManifestTable,
} from './rls-manifest.js';

// Checks the live database against the rules of database design D2, D3, D17
// and D18 (threat model PG-1, PG-2, PG-5, PG-7, TOP-8). CI runs them on a
// database migrated from scratch (checks/database-checks.int.spec.ts);
// `findChildPartitionGrants` is also meant for the hourly scheduled job (D3).
// Each check returns findings; an empty list means the rule holds.

export interface Queryable {
  query<Row extends object>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

export interface CheckFinding {
  readonly check: string;
  readonly subject: string;
  readonly message: string;
}

/**
 * Options for runDatabaseChecks. The same full set of checks runs after
 * every migration phase (pre, post, all): a table removed in this release's
 * post phase is marked `dropping` in the manifest instead of skipping checks.
 */
export interface DatabaseCheckOptions {
  readonly schemas?: readonly string[];
  readonly manifest?: readonly ManifestTable[];
  readonly loginRoles?: readonly string[];
  /** Expected `ALTER ROLE ... SET` values per login role. */
  readonly roleSettings?: Readonly<Record<string, readonly string[]>>;
}

const CLASSIFICATION =
  /^class=(?:public|internal|confidential|pii|sensitive|exam_content)(?:[\s;]|$)/;
const WRITE_PRIVILEGES = new Set(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']);
const REFERENCE_WRITERS = new Set(['app_refdata_sync', MIGRATOR_ROLE]);
const DEFINER_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
/** Memberships a login role may hold: Aurora IAM database authentication. */
const ALLOWED_LOGIN_MEMBERSHIPS: readonly string[] = ['rds_iam'];
/** Roles that must never read restricted exam content (D2 kind Gx, D17). */
const EXAM_CONTENT_EXCLUDED_ROLES: readonly string[] = [
  'app_api',
  'app_ai_tutor',
  'app_reporting',
  'app_worker',
];
/** Kinds that must name their scope columns (D2). */
const KINDS_WITH_SCOPE: Readonly<Partial<Record<string, string>>> = {
  T: 'tenant_id',
  S: 'student_id',
  H: '',
  M: '',
  Pn: '',
  C: '',
};
/** Schemas the checks never treat as ours. */
const SYSTEM_SCHEMA_FILTER =
  "n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'schema_migrations')";

function defaultRoleSettings(): Record<string, string[]> {
  return Object.fromEntries(
    LOGIN_ROLES.map((role) => [
      role,
      [
        `idle_in_transaction_session_timeout=${LOGIN_ROLE_SETTINGS[role].idleInTransactionTimeout}`,
        `statement_timeout=${LOGIN_ROLE_SETTINGS[role].statementTimeout}`,
        `transaction_timeout=${LOGIN_ROLE_SETTINGS[role].transactionTimeout}`,
      ],
    ]),
  );
}

/** Roles that own a relation, function or schema in this database. */
const OWNER_ROLES_SQL = `
  SELECT r.rolname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
   WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  UNION
  SELECT r.rolname FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
   WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  UNION
  SELECT r.rolname FROM pg_catalog.pg_namespace n
    JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
   WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'`;

/**
 * D17 / D3: every login role exists, can log in, is not a superuser, has no
 * BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION, owns nothing, is a member
 * (directly or indirectly) of no role except `rds_iam`, has no CREATE on any
 * schema and no CREATE or TEMPORARY on the database, and carries its
 * server-side timeouts. Any other `app_*` login role is unknown and fails.
 */
export async function checkLoginRoles(
  db: Queryable,
  loginRoles: readonly string[] = LOGIN_ROLES,
  roleSettings: Readonly<Record<string, readonly string[]>> = defaultRoleSettings(),
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const add = (subject: string, message: string): void => {
    findings.push({ check: 'login-role', subject, message });
  };

  const { rows: roles } = await db.query<{
    rolname: string;
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
    rolreplication: boolean;
    settings: string[];
  }>(
    `SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
            r.rolcreatedb, r.rolreplication,
            coalesce((SELECT d.setconfig FROM pg_catalog.pg_db_role_setting d
                       WHERE d.setrole = r.oid AND d.setdatabase = 0), '{}') AS settings
       FROM pg_catalog.pg_roles r
      WHERE r.rolname = ANY($1::text[])`,
    [loginRoles],
  );
  const byName = new Map(roles.map((role) => [role.rolname, role]));
  for (const name of loginRoles) {
    const role = byName.get(name);
    if (role === undefined) {
      add(name, 'login role is missing');
      continue;
    }
    if (!role.rolcanlogin) add(name, 'cannot log in');
    if (role.rolsuper) add(name, 'is a superuser');
    if (role.rolbypassrls) add(name, 'has BYPASSRLS');
    if (role.rolcreaterole) add(name, 'has CREATEROLE');
    if (role.rolcreatedb) add(name, 'has CREATEDB');
    if (role.rolreplication) add(name, 'has REPLICATION');
    for (const expected of roleSettings[name] ?? []) {
      if (!role.settings.includes(expected)) add(name, `missing role setting ${expected}`);
    }
  }

  const { rows: unknown } = await db.query<{ rolname: string }>(
    `SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolcanlogin AND rolname LIKE 'app\\_%' AND rolname <> ALL($1::text[])`,
    [[...loginRoles, MIGRATOR_ROLE]],
  );
  for (const role of unknown) add(role.rolname, 'unknown app_* login role (not in D17)');

  const { rows: owners } = await db.query<{ rolname: string }>(OWNER_ROLES_SQL);
  const ownerRoles = new Set(owners.map((owner) => owner.rolname));
  for (const name of loginRoles) {
    if (ownerRoles.has(name)) add(name, 'owns database objects');
  }

  const { rows: memberships } = await db.query<{ login_role: string; member_of: string }>(
    `WITH RECURSIVE member_of(member, roleid) AS (
       SELECT m.member, m.roleid
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles r ON r.oid = m.member
        WHERE r.rolname = ANY($1::text[])
       UNION
       SELECT mo.member, m.roleid
         FROM member_of mo
         JOIN pg_catalog.pg_auth_members m ON m.member = mo.roleid
     )
     SELECT l.rolname AS login_role, g.rolname AS member_of
       FROM member_of mo
       JOIN pg_catalog.pg_roles l ON l.oid = mo.member
       JOIN pg_catalog.pg_roles g ON g.oid = mo.roleid`,
    [loginRoles],
  );
  // Any membership hands a login role another role's rights: a table owner,
  // rds_superuser, or a built-in pg_* role that reads, writes or signals past
  // RLS. Only the allowlist below may appear.
  for (const membership of memberships) {
    if (ALLOWED_LOGIN_MEMBERSHIPS.includes(membership.member_of)) continue;
    add(membership.login_role, `is a member of ${membership.member_of}`);
  }

  // No login role may create objects (it would own them) or temporary tables.
  const { rows: rights } = await db.query<{ role: string; what: string }>(
    `SELECT r.rolname AS role, 'CREATE on schema ' || n.nspname AS what
       FROM pg_catalog.pg_roles r
      CROSS JOIN pg_catalog.pg_namespace n
      WHERE r.rolname = ANY($1::text[])
        AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
     UNION ALL
     SELECT r.rolname, 'CREATE on the database'
       FROM pg_catalog.pg_roles r
      WHERE r.rolname = ANY($1::text[])
        AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CREATE')
     UNION ALL
     SELECT r.rolname, 'TEMPORARY on the database'
       FROM pg_catalog.pg_roles r
      WHERE r.rolname = ANY($1::text[])
        AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'TEMPORARY')
     ORDER BY 1, 2`,
    [loginRoles],
  );
  for (const right of rights) add(right.role, `has ${right.what}`);

  const { rows: migrator } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = $1',
    [MIGRATOR_ROLE],
  );
  if (migrator[0]?.rolsuper === true || migrator[0]?.rolbypassrls === true) {
    add(MIGRATOR_ROLE, 'the migrator must be NOSUPERUSER and NOBYPASSRLS');
  }
  return findings;
}

interface TableRow {
  name: string;
  owner: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
  relispartition: boolean;
}

interface GrantRow {
  name: string;
  grantee: string;
  privilege: string;
  /** Set for a column-level grant (pg_attribute.attacl). */
  column: string | null;
}

/**
 * Table-level grants (pg_class.relacl) and column-level grants
 * (pg_attribute.attacl), without the owner's own privileges. Column grants
 * are listed separately: missing them would let `GRANT SELECT (col)` slip
 * past every check.
 */
function grantsSql(where: string): string {
  return `
    SELECT n.nspname || '.' || c.relname AS name,
           CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
           a.privilege_type AS privilege, NULL::text AS column
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
     WHERE ${where} AND a.grantee <> c.relowner
    UNION ALL
    SELECT n.nspname || '.' || c.relname AS name,
           CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
           a.privilege_type AS privilege, att.attname::text AS column
      FROM pg_catalog.pg_attribute att
      JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
     WHERE ${where} AND att.attacl IS NOT NULL AND att.attnum > 0 AND NOT att.attisdropped
       AND a.grantee <> c.relowner`;
}

function describeGrant(grant: GrantRow): string {
  return grant.column === null
    ? `${grant.grantee} has ${grant.privilege}`
    : `${grant.grantee} has ${grant.privilege} on column ${grant.column}`;
}

async function tableGrants(db: Queryable, schemas: readonly string[]): Promise<GrantRow[]> {
  const { rows } = await db.query<GrantRow>(
    grantsSql("c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = ANY($1::text[])"),
    [schemas],
  );
  return rows;
}

/**
 * D3 / PG-7: no role but the owner has a privilege on a child partition,
 * because the parent's RLS does not apply when a child is queried directly.
 * Used by CI and by the scheduled grant check.
 */
export async function findChildPartitionGrants(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<GrantRow>(
    grantsSql('c.relispartition AND n.nspname = ANY($1::text[])'),
    [schemas],
  );
  return rows.map((row) => ({
    check: 'partition-grant',
    subject: row.name,
    message:
      row.column === null
        ? `${row.grantee} has ${row.privilege} on a child partition`
        : `${row.grantee} has ${row.privilege} on column ${row.column} of a child partition`,
  }));
}

const POLICY_COMMAND_PRIVILEGE: Readonly<Record<string, string>> = {
  SELECT: 'SELECT',
  INSERT: 'INSERT',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
};

/**
 * D2 / D3 manifest check: every table is listed with its kind; RLS, FORCE and
 * at least one policy where the kind needs it; no FOR ALL policy and no
 * policy without a role; no grant or policy the manifest does not list;
 * reference (R) tables written only by app_refdata_sync; scope-defining
 * tables written only by their function owner.
 */
export async function checkRlsManifest(
  db: Queryable,
  manifest: readonly ManifestTable[] = RLS_MANIFEST,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const add = (check: string, subject: string, message: string): void => {
    findings.push({ check, subject, message });
  };

  const { rows: tables } = await db.query<TableRow>(
    `SELECT n.nspname || '.' || c.relname AS name, pg_catalog.pg_get_userbyid(c.relowner) AS owner,
            c.relrowsecurity, c.relforcerowsecurity, c.relispartition
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])`,
    [schemas],
  );
  const { rows: policies } = await db.query<{
    name: string;
    policyname: string;
    cmd: string;
    roles: string[];
  }>(
    `SELECT schemaname || '.' || tablename AS name, policyname, cmd, roles::text[] AS roles
       FROM pg_catalog.pg_policies
      WHERE schemaname = ANY($1::text[])`,
    [schemas],
  );
  const grants = await tableGrants(db, schemas);
  const { rows: columns } = await db.query<{
    name: string;
    column: string;
    comment: string | null;
  }>(
    `SELECT n.nspname || '.' || c.relname AS name, a.attname AS column,
            pg_catalog.col_description(c.oid, a.attnum) AS comment
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname = ANY($1::text[])
      ORDER BY a.attnum`,
    [schemas],
  );
  const { rows: indexes } = await db.query<{
    name: string;
    index: string;
    primary: boolean;
    first_column: string | null;
  }>(
    `SELECT n.nspname || '.' || c.relname AS name, ic.relname AS index, i.indisprimary AS primary,
            (SELECT a.attname FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) AS first_column
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])
      ORDER BY i.indisprimary DESC, ic.relname`,
    [schemas],
  );

  const entries = new Map(manifest.map((entry) => [entry.table, entry]));
  const parents = tables.filter((table) => !table.relispartition);
  for (const entry of manifest) {
    // A dropping entry may outlive its table (post-deploy drop, D20).
    if (entry.dropping !== true && !parents.some((table) => table.name === entry.table)) {
      add('manifest-stale', entry.table, 'listed in the manifest but not in the database');
    }
  }

  for (const table of parents) {
    const entry = entries.get(table.name);
    if (entry === undefined) {
      add('manifest-missing', table.name, 'table is not listed in the RLS manifest');
      continue;
    }
    const tablePolicies = policies.filter((policy) => policy.name === table.name);
    if (!KINDS_WITHOUT_RLS.includes(entry.kind)) {
      if (!table.relrowsecurity || !table.relforcerowsecurity) {
        add(
          'rls-not-forced',
          table.name,
          `kind ${entry.kind} needs ENABLE and FORCE ROW LEVEL SECURITY`,
        );
      }
      if (tablePolicies.length === 0) {
        add('rls-no-policy', table.name, `kind ${entry.kind} needs at least one policy`);
      }
    }
    for (const policy of tablePolicies) {
      if (policy.cmd === 'ALL') {
        add('policy-for-all', table.name, `policy ${policy.policyname} is FOR ALL`);
      }
      for (const role of policy.roles) {
        if (role === 'public') {
          add('policy-without-role', table.name, `policy ${policy.policyname} has no TO role`);
          continue;
        }
        const privilege = POLICY_COMMAND_PRIVILEGE[policy.cmd];
        const columnPrivileges = Object.values(entry.columnGrants?.[role] ?? {}).flat();
        if (
          privilege !== undefined &&
          !(entry.grants[role] ?? []).includes(privilege as never) &&
          !columnPrivileges.includes(privilege as never)
        ) {
          add(
            'policy-not-in-manifest',
            table.name,
            `policy ${policy.policyname} is for ${role} ${policy.cmd}, which the manifest does not grant`,
          );
        }
      }
    }
    checkKind(
      entry,
      columns.filter((column) => column.name === table.name),
      indexes.filter((index) => index.name === table.name),
      tablePolicies,
      grants.filter((grant) => grant.name === table.name),
      add,
    );
    for (const grant of grants.filter((row) => row.name === table.name)) {
      if (grant.column === null) {
        if (!(entry.grants[grant.grantee] ?? []).includes(grant.privilege as never)) {
          add(
            'grant-not-in-manifest',
            table.name,
            `${describeGrant(grant)}, which the manifest does not list`,
          );
        }
      } else if (
        !(entry.columnGrants?.[grant.grantee]?.[grant.column] ?? []).includes(
          grant.privilege as never,
        )
      ) {
        add(
          'column-grant-not-in-manifest',
          table.name,
          `${describeGrant(grant)}, which the manifest does not list`,
        );
      }
      if (
        entry.kind === 'R' &&
        WRITE_PRIVILEGES.has(grant.privilege) &&
        !REFERENCE_WRITERS.has(grant.grantee)
      ) {
        add(
          'reference-write-grant',
          table.name,
          `${describeGrant(grant)} on a reference table; only app_refdata_sync writes R tables`,
        );
      }
      if (
        entry.scopeDefining !== undefined &&
        WRITE_PRIVILEGES.has(grant.privilege) &&
        grant.grantee !== entry.scopeDefining.functionOwner
      ) {
        add(
          'scope-defining-write-grant',
          table.name,
          `${describeGrant(grant)}; only ${entry.scopeDefining.functionOwner} writes this scope-defining table`,
        );
      }
    }
  }
  return findings;
}

/**
 * Kind-specific rules of D2: scope columns exist; T tables lead every index
 * (the primary key included) with tenant_id; S tables have an index leading
 * with student_id; G tables hold no pii, sensitive or exam_content column;
 * Gx tables are never granted to the excluded roles; Gr tables give app roles
 * SELECT policies only.
 */
function checkKind(
  entry: ManifestTable,
  columns: readonly { column: string; comment: string | null }[],
  indexes: readonly { index: string; primary: boolean; first_column: string | null }[],
  policies: readonly { policyname: string; cmd: string; roles: string[] }[],
  grants: readonly GrantRow[],
  add: (check: string, subject: string, message: string) => void,
): void {
  const table = entry.table;
  const names = new Set(columns.map((column) => column.column));
  for (const column of entry.scopeColumns) {
    if (!names.has(column)) add('scope-columns', table, `scope column ${column} does not exist`);
  }
  const required = KINDS_WITH_SCOPE[entry.kind];
  if (required !== undefined) {
    if (entry.scopeColumns.length === 0) {
      add('scope-columns', table, `kind ${entry.kind} must name its scope columns`);
    } else if (required !== '' && !entry.scopeColumns.includes(required)) {
      add('scope-columns', table, `kind ${entry.kind} needs ${required} among its scope columns`);
    }
  }

  switch (entry.kind) {
    case 'T':
      for (const index of indexes) {
        if (index.first_column !== 'tenant_id') {
          add(
            'tenant-key',
            table,
            `${index.primary ? 'primary key' : 'index'} ${index.index} does not start with tenant_id`,
          );
        }
      }
      break;
    case 'S':
      if (!indexes.some((index) => index.first_column === 'student_id')) {
        add('student-key', table, 'no index starts with student_id');
      }
      break;
    case 'G':
      for (const column of columns) {
        const level = /^class=(pii|sensitive|exam_content)\b/.exec(column.comment ?? '')?.[1];
        if (level !== undefined) {
          add('global-personal-data', table, `column ${column.column} is classified ${level}`);
        }
      }
      break;
    case 'Gx':
      for (const grant of grants) {
        if (EXAM_CONTENT_EXCLUDED_ROLES.includes(grant.grantee)) {
          add('exam-content-grant', table, `${describeGrant(grant)} on restricted exam content`);
        }
      }
      break;
    case 'Gr':
      for (const policy of policies) {
        if (policy.cmd === 'SELECT') continue;
        for (const role of policy.roles.filter((name) => name.startsWith('app_'))) {
          add(
            'registry-write-policy',
            table,
            `policy ${policy.policyname} gives ${role} ${policy.cmd}; app roles only read a registry`,
          );
        }
      }
      break;
    default:
      break;
  }
}

/**
 * No `app_*` or `fn_*` role, login or NOLOGIN, holds a built-in `pg_*` role,
 * directly or through another role (a login inherits what its NOLOGIN groups
 * hold). Only roles on the allowlist in roles.ts (empty) may appear.
 */
export async function checkBuiltinRoleMemberships(
  db: Queryable,
  rolePattern = '^(app|fn)_',
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ role: string; builtin: string }>(
    `WITH RECURSIVE member_of(member, roleid) AS (
       SELECT m.member, m.roleid
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles r ON r.oid = m.member
        WHERE r.rolname ~ $1
       UNION
       SELECT mo.member, m.roleid
         FROM member_of mo
         JOIN pg_catalog.pg_auth_members m ON m.member = mo.roleid
     )
     SELECT DISTINCT r.rolname AS role, g.rolname AS builtin
       FROM member_of mo
       JOIN pg_catalog.pg_roles r ON r.oid = mo.member
       JOIN pg_catalog.pg_roles g ON g.oid = mo.roleid
      WHERE g.rolname ~ '^pg_' AND g.rolname <> ALL($2::text[])
      ORDER BY 1, 2`,
    [rolePattern, ALLOWED_BUILTIN_ROLES],
  );
  return rows.map((row) => ({
    check: 'builtin-role-membership',
    subject: row.role,
    message: `is a member of the built-in role ${row.builtin}`,
  }));
}

/** N5: every grant on a sequence in a managed schema is listed. */
export async function checkSequenceGrants(
  db: Queryable,
  sequenceGrants: Readonly<
    Record<string, Readonly<Record<string, readonly string[]>>>
  > = SEQUENCE_GRANTS,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<GrantRow>(
    grantsSql("c.relkind = 'S' AND n.nspname = ANY($1::text[])"),
    [schemas],
  );
  return rows
    .filter((row) => !(sequenceGrants[row.name]?.[row.grantee] ?? []).includes(row.privilege))
    .map((row) => ({
      check: 'sequence-grant',
      subject: row.name,
      message: `${row.grantee} has ${row.privilege} on a sequence`,
    }));
}

/**
 * D7: PUBLIC has no USAGE or CREATE on a managed schema and cannot execute
 * a function in one (a function is executable by PUBLIC until revoked).
 */
export async function checkPublicAccess(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows: schemaRows } = await db.query<{ name: string; privilege: string }>(
    `SELECT n.nspname AS name, a.privilege_type AS privilege
       FROM pg_catalog.pg_namespace n
      CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
      WHERE n.nspname = ANY($1::text[]) AND a.grantee = 0`,
    [schemas],
  );
  const { rows: functionRows } = await db.query<{ name: string }>(
    `SELECT n.nspname || '.' || p.proname || '(' ||
            pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' AS name
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1::text[])
        AND (p.proacl IS NULL OR EXISTS (
              SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a
               WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))`,
    [schemas],
  );
  return [
    ...schemaRows.map((row) => ({
      check: 'public-access',
      subject: row.name,
      message: `PUBLIC has ${row.privilege} on the schema`,
    })),
    ...functionRows.map((row) => ({
      check: 'public-access',
      subject: row.name,
      message: 'PUBLIC can execute it',
    })),
  ];
}

/**
 * D1: every table, view, sequence and function lives in a managed schema, so
 * the other checks see it. Objects that belong to an extension (pg_partman,
 * pgvector, btree_gist) and the migration history are not ours and are skipped.
 */
export async function checkUnmanagedObjects(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ name: string; kind: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, 'relation' AS kind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
        AND ${SYSTEM_SCHEMA_FILTER} AND n.nspname <> ALL($1::text[])
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                         WHERE d.classid = 'pg_catalog.pg_class'::regclass
                           AND d.objid = c.oid AND d.deptype = 'e')
     UNION ALL
     SELECT n.nspname || '.' || p.proname || '(' ||
            pg_catalog.pg_get_function_identity_arguments(p.oid) || ')', 'function'
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE ${SYSTEM_SCHEMA_FILTER} AND n.nspname <> ALL($1::text[])
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                         WHERE d.classid = 'pg_catalog.pg_proc'::regclass
                           AND d.objid = p.oid AND d.deptype = 'e')
     ORDER BY 1`,
    [schemas],
  );
  return rows.map((row) => ({
    check: 'unmanaged-object',
    subject: row.name,
    message: `${row.kind} outside the managed schemas, where no check covers it`,
  }));
}

/**
 * PG-11: transactions open longer than the threshold (default 5 minutes)
 * hold back the xid8 horizon that the audit sealer and outbox relays read.
 * For the scheduled alert (task 10). The monitoring login needs to see other
 * roles' sessions (pg_stat_activity), which task 10 decides. Never returns
 * query text: it may hold personal data.
 */
export async function findLongTransactions(
  db: Queryable,
  thresholdMs = 300_000,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{
    pid: number;
    role: string | null;
    seconds: number;
    state: string | null;
  }>(
    `SELECT pid, usename AS role, state,
            floor(extract(epoch FROM (now() - xact_start)))::int AS seconds
       FROM pg_catalog.pg_stat_activity
      WHERE xact_start IS NOT NULL
        AND pid <> pg_catalog.pg_backend_pid()
        AND now() - xact_start > $1::int * interval '1 millisecond'
      ORDER BY xact_start`,
    [Math.trunc(thresholdMs)],
  );
  return rows.map((row) => ({
    check: 'long-transaction',
    subject: `pid ${row.pid}`,
    message: `${row.role ?? 'unknown role'} has had a transaction open for ${row.seconds} s (state ${row.state ?? 'unknown'})`,
  }));
}

/** D3 / 01 §12 #14: every view runs with the caller's rights. */
export async function checkViews(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ name: string; options: string[] | null; relkind: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, c.reloptions AS options, c.relkind::text AS relkind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND n.nspname = ANY($1::text[])`,
    [schemas],
  );
  return rows
    .filter(
      (row) =>
        row.relkind === 'm' ||
        !(row.options ?? []).some((option) => /^security_invoker=(?:true|on|yes|1)$/i.test(option)),
    )
    .map((row) => ({
      check: 'view-security-invoker',
      subject: row.name,
      message:
        row.relkind === 'm'
          ? 'materialized views cannot run with the caller rights; not allowed in managed schemas'
          : 'view lacks security_invoker = true, so it would skip row-level security',
    }));
}

/**
 * D3 SECURITY DEFINER rules 1–3 (threat model PG-5): a dedicated NOLOGIN
 * `fn_*` owner without BYPASSRLS that owns no table; `SET search_path =
 * pg_catalog, pg_temp`; no EXECUTE for PUBLIC.
 */
export async function checkSecurityDefinerFunctions(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const { rows } = await db.query<{
    name: string;
    owner: string;
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    owns_tables: boolean;
    config: string[] | null;
    public_execute: boolean;
  }>(
    `SELECT p.oid::regprocedure::text AS name, r.rolname AS owner, r.rolcanlogin, r.rolsuper,
            r.rolbypassrls,
            EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner = r.oid) AS owns_tables,
            p.proconfig AS config,
            (p.proacl IS NULL OR EXISTS (
               SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_execute
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
      WHERE p.prosecdef AND n.nspname = ANY($1::text[])`,
    [schemas],
  );
  for (const fn of rows) {
    const add = (message: string): void => {
      findings.push({ check: 'security-definer', subject: fn.name, message });
    };
    if (!fn.owner.startsWith('fn_')) add(`owner ${fn.owner} is not a dedicated fn_* role`);
    if (fn.rolcanlogin) add(`owner ${fn.owner} can log in`);
    if (fn.rolsuper || fn.rolbypassrls) add(`owner ${fn.owner} is a superuser or has BYPASSRLS`);
    if (fn.owns_tables) add(`owner ${fn.owner} owns tables`);
    if (!(fn.config ?? []).includes(DEFINER_SEARCH_PATH)) {
      add(`must SET ${DEFINER_SEARCH_PATH.replace('=', ' = ')}`);
    }
    if (fn.public_execute) add('PUBLIC can execute it; REVOKE EXECUTE ... FROM PUBLIC');
  }
  return findings;
}

/** D18 / TOP-8: every column carries `COMMENT ... IS 'class=<level>'`. */
export async function checkColumnClassification(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ name: string; column: string; comment: string | null }>(
    `SELECT n.nspname || '.' || c.relname AS name, a.attname AS column,
            pg_catalog.col_description(c.oid, a.attnum) AS comment
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname = ANY($1::text[])`,
    [schemas],
  );
  return rows
    .filter((row) => row.comment === null || !CLASSIFICATION.test(row.comment))
    .map((row) => ({
      check: 'column-classification',
      subject: `${row.name}.${row.column}`,
      message:
        "missing COMMENT ON COLUMN ... IS 'class=<public|internal|confidential|pii|sensitive|exam_content>'",
    }));
}

/** D3: no default privileges for anyone (they would reach child partitions). */
export async function checkDefaultPrivileges(db: Queryable): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ owner: string; schema: string | null; grantee: string }>(
    `SELECT pg_catalog.pg_get_userbyid(d.defaclrole) AS owner,
            d.defaclnamespace::regnamespace::text AS schema,
            CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee
       FROM pg_catalog.pg_default_acl d
      CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
      WHERE a.grantee <> d.defaclrole`,
  );
  return rows.map((row) => ({
    check: 'default-privileges',
    subject: `${row.owner} in ${row.schema ?? 'all schemas'}`,
    message: `default privileges grant to ${row.grantee}; grant explicitly per table instead`,
  }));
}

/**
 * D3 / review AUTO-1: an fn_* role owns definer functions, so acting as it
 * means running their writes without their checks. No role may be a member
 * of an fn_* role, except app_migrator, which holds it from
 * createrole_self_grant to hand over function ownership. Each fn_* role is
 * NOLOGIN, without dangerous attributes, owns no relation and has no CREATE
 * on any schema (it gets CREATE only for the hand-over migration).
 */
export async function checkFunctionOwnerRoles(
  db: Queryable,
  rolePattern = '^fn_',
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const add = (subject: string, message: string): void => {
    findings.push({ check: 'function-owner', subject, message });
  };
  const { rows: roles } = await db.query<{
    rolname: string;
    unsafe: boolean;
    owns: boolean;
  }>(
    `SELECT r.rolname,
            (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
             OR r.rolreplication) AS unsafe,
            EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner = r.oid) AS owns
       FROM pg_catalog.pg_roles r WHERE r.rolname ~ $1 ORDER BY r.rolname`,
    [rolePattern],
  );
  for (const role of roles) {
    if (role.unsafe) add(role.rolname, 'can log in or has a dangerous attribute');
    if (role.owns) add(role.rolname, 'owns relations');
  }
  const { rows: members } = await db.query<{ role: string; member: string }>(
    `SELECT g.rolname AS role, r.rolname AS member
       FROM pg_catalog.pg_auth_members m
       JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
       JOIN pg_catalog.pg_roles r ON r.oid = m.member
      WHERE g.rolname ~ $1 AND r.rolname <> $2
      ORDER BY 1, 2`,
    [rolePattern, MIGRATOR_ROLE],
  );
  for (const row of members) {
    add(row.role, `has member ${row.member}; no role may act as a function owner`);
  }
  const { rows: creators } = await db.query<{ role: string; schema: string }>(
    `SELECT r.rolname AS role, n.nspname AS schema
       FROM pg_catalog.pg_roles r
      CROSS JOIN pg_catalog.pg_namespace n
      WHERE r.rolname ~ $1 AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
      ORDER BY 1, 2`,
    [rolePattern],
  );
  for (const row of creators) add(row.role, `has CREATE on schema ${row.schema}`);
  return findings;
}

/**
 * Review SF-2 / SEC-N4: every function in a managed schema is listed in
 * FUNCTION_GRANTS with the exact roles that may EXECUTE it.
 */
export async function checkFunctionGrants(
  db: Queryable,
  functionGrants: Readonly<Record<string, readonly string[]>> = FUNCTION_GRANTS,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ name: string; grantees: string[] }>(
    `SELECT pg_catalog.format('%s.%s(%s)', n.nspname, p.proname,
                              pg_catalog.oidvectortypes(p.proargtypes)) AS name,
            coalesce((SELECT array_agg(pg_catalog.pg_get_userbyid(a.grantee)::text ORDER BY 1)
                        FROM pg_catalog.aclexplode(p.proacl) a
                       WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> 0
                         AND a.grantee <> p.proowner), '{}'::text[]) AS grantees
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                         WHERE d.classid = 'pg_catalog.pg_proc'::regclass
                           AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1`,
    [schemas],
  );
  const findings: CheckFinding[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    seen.add(row.name);
    const allowed = functionGrants[row.name];
    if (allowed === undefined) {
      findings.push({
        check: 'function-manifest-missing',
        subject: row.name,
        message: 'function is not listed in FUNCTION_GRANTS',
      });
      continue;
    }
    for (const grantee of row.grantees) {
      if (!allowed.includes(grantee)) {
        findings.push({
          check: 'function-grant-not-in-manifest',
          subject: row.name,
          message: `${grantee} has EXECUTE, which the manifest does not list`,
        });
      }
    }
  }
  for (const name of Object.keys(functionGrants)) {
    const schema = name.slice(0, name.indexOf('.'));
    if (schemas.includes(schema) && !seen.has(name)) {
      findings.push({
        check: 'function-manifest-stale',
        subject: name,
        message: 'listed in FUNCTION_GRANTS but not in the database',
      });
    }
  }
  return findings;
}

/**
 * Review SEC-N5: the tenant context is only ever transaction-local (D21). A
 * stored role or database setting for an app.* key would give every session
 * a scope before the helper runs, so none may exist that applies to this
 * database (cluster-wide role settings included).
 */
export async function checkContextRoleSettings(db: Queryable): Promise<CheckFinding[]> {
  const { rows } = await db.query<{ subject: string; key: string }>(
    `SELECT CASE
              WHEN s.setrole = 0 THEN 'database ' || coalesce(d.datname, '?')
              WHEN s.setdatabase = 0 THEN 'role ' || pg_catalog.pg_get_userbyid(s.setrole)
              ELSE 'role ' || pg_catalog.pg_get_userbyid(s.setrole) || ' in database '
                   || coalesce(d.datname, '?')
            END AS subject,
            split_part(c, '=', 1) AS key
       FROM pg_catalog.pg_db_role_setting s
       LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
      CROSS JOIN LATERAL unnest(s.setconfig) AS c
      WHERE c ~* '^app\\.'
        AND s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database
                                   WHERE datname = pg_catalog.current_database()))
      ORDER BY 1, 2`,
  );
  return rows.map((row) => ({
    check: 'context-setting',
    subject: row.subject,
    message: `stores ${row.key}; the tenant context is only ever transaction-local (D21)`,
  }));
}

/** Runs every check. An empty result means the database follows the rules. */
export async function runDatabaseChecks(
  db: Queryable,
  options: DatabaseCheckOptions = {},
): Promise<CheckFinding[]> {
  const schemas = options.schemas ?? MANAGED_SCHEMAS;
  return [
    ...(await checkLoginRoles(db, options.loginRoles, options.roleSettings)),
    ...(await checkRlsManifest(db, options.manifest, schemas)),
    ...(await findChildPartitionGrants(db, schemas)),
    ...(await checkViews(db, schemas)),
    ...(await checkSecurityDefinerFunctions(db, schemas)),
    ...(await checkColumnClassification(db, schemas)),
    ...(await checkDefaultPrivileges(db)),
    ...(await checkSequenceGrants(db, SEQUENCE_GRANTS, schemas)),
    ...(await checkPublicAccess(db, schemas)),
    ...(await checkUnmanagedObjects(db, schemas)),
    ...(await checkBuiltinRoleMemberships(db)),
    ...(await checkFunctionOwnerRoles(db)),
    ...(await checkFunctionGrants(db, FUNCTION_GRANTS, schemas)),
    ...(await checkContextRoleSettings(db)),
  ];
}
