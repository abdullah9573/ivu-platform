import { MANAGED_SCHEMAS } from '../schemas.js';
import { grantsSql, type CheckFinding, type GrantRow, type Queryable } from './check-support.js';
import { FUNCTION_GRANTS, POST_DEPLOY_FUNCTIONS, SEQUENCE_GRANTS } from './rls-manifest.js';

// The grant checks of database design D3 and D7 (threat model PG-5, PG-7):
// child partitions, sequences, PUBLIC, default privileges and functions.

const DEFINER_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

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

/** Each live function is listed and has EXECUTE only for the roles listed. */
function unlistedFunctionGrants(
  rows: readonly { name: string; grantees: string[] }[],
  functionGrants: Readonly<Record<string, readonly string[]>>,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const row of rows) {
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
  return findings;
}

/**
 * Review SF-2 / SEC-N4: every function in a managed schema is listed in
 * FUNCTION_GRANTS with the exact roles that may EXECUTE it. A listed
 * function that this release creates in its post-deploy phase
 * (`postDeployFunctions`) may be missing only right after the `pre` phase
 * (D20, review S9); after `post` or `all` a missing one is stale as usual.
 */
export async function checkFunctionGrants(
  db: Queryable,
  functionGrants: Readonly<Record<string, readonly string[]>> = FUNCTION_GRANTS,
  schemas: readonly string[] = MANAGED_SCHEMAS,
  postDeployFunctions: readonly string[] = POST_DEPLOY_FUNCTIONS,
  phase?: 'pre' | 'post' | 'all',
): Promise<CheckFinding[]> {
  const mayBeMissing = phase === 'pre' ? postDeployFunctions : [];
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
  const findings = unlistedFunctionGrants(rows, functionGrants);
  const seen = new Set(rows.map((row) => row.name));
  for (const name of Object.keys(functionGrants)) {
    const schema = name.slice(0, name.indexOf('.'));
    if (schemas.includes(schema) && !seen.has(name) && !mayBeMissing.includes(name)) {
      findings.push({
        check: 'function-manifest-stale',
        subject: name,
        message: 'listed in FUNCTION_GRANTS but not in the database',
      });
    }
  }
  return findings;
}
