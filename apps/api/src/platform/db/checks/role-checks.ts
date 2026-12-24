import {
  ALLOWED_BUILTIN_ROLES,
  LOGIN_ROLE_SETTINGS,
  LOGIN_ROLES,
  MIGRATOR_ROLE,
} from '../roles.js';
import type { CheckFinding, Queryable } from './check-support.js';

// The role checks of database design D3 and D17 (threat model PG-2, PG-5):
// login roles, built-in role memberships and the fn_* function owners.

/** Memberships a login role may hold: Aurora IAM database authentication. */
const ALLOWED_LOGIN_MEMBERSHIPS: readonly string[] = ['rds_iam'];

/** Adds one finding about `subject`. */
type AddFinding = (subject: string, message: string) => void;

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

/** Each login role exists, can log in, has no dangerous attribute and carries its settings. */
async function checkLoginRoleAttributes(
  db: Queryable,
  loginRoles: readonly string[],
  roleSettings: Readonly<Record<string, readonly string[]>>,
  add: AddFinding,
): Promise<void> {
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
}

/** No unknown app_* login role, and no login role owns anything. */
async function checkUnknownAndOwners(
  db: Queryable,
  loginRoles: readonly string[],
  add: AddFinding,
): Promise<void> {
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
}

/** A login role is a member (directly or indirectly) of no role but the allowlist. */
async function checkLoginMemberships(
  db: Queryable,
  loginRoles: readonly string[],
  add: AddFinding,
): Promise<void> {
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
}

/** No login role may create objects (it would own them) or temporary tables. */
async function checkLoginCreateRights(
  db: Queryable,
  loginRoles: readonly string[],
  add: AddFinding,
): Promise<void> {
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
}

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
  const add: AddFinding = (subject, message) => {
    findings.push({ check: 'login-role', subject, message });
  };
  await checkLoginRoleAttributes(db, loginRoles, roleSettings, add);
  await checkUnknownAndOwners(db, loginRoles, add);
  await checkLoginMemberships(db, loginRoles, add);
  await checkLoginCreateRights(db, loginRoles, add);
  const { rows: migrator } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = $1',
    [MIGRATOR_ROLE],
  );
  if (migrator[0]?.rolsuper === true || migrator[0]?.rolbypassrls === true) {
    add(MIGRATOR_ROLE, 'the migrator must be NOSUPERUSER and NOBYPASSRLS');
  }
  return findings;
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
  const add: AddFinding = (subject, message) => {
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
