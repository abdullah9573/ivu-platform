// Shared pieces of the database checks (database-checks.ts): the query
// interface, the finding shape and the grant listing several checks read.

/** The one method the checks need from a database client. */
export interface Queryable {
  query<Row extends object>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

/** One broken rule: which check, on what, and why. */
export interface CheckFinding {
  readonly check: string;
  readonly subject: string;
  readonly message: string;
}

/** One grant on a relation, without the owner's own privileges. */
export interface GrantRow {
  name: string;
  grantee: string;
  privilege: string;
  /** Set for a column-level grant (pg_attribute.attacl). */
  column: string | null;
}

/** Schemas the checks never treat as ours. */
export const SYSTEM_SCHEMA_FILTER =
  "n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'schema_migrations')";

/**
 * Table-level grants (pg_class.relacl) and column-level grants
 * (pg_attribute.attacl), without the owner's own privileges. Column grants
 * are listed separately: missing them would let `GRANT SELECT (col)` slip
 * past every check.
 */
export function grantsSql(where: string): string {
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

/** A grant in words, naming its column when it has one. */
export function describeGrant(grant: GrantRow): string {
  return grant.column === null
    ? `${grant.grantee} has ${grant.privilege}`
    : `${grant.grantee} has ${grant.privilege} on column ${grant.column}`;
}

/** Whether pg_partman is installed (its part_config table exists). */
export async function partmanPresent(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    "SELECT pg_catalog.to_regclass('partman.part_config') IS NOT NULL AS present",
  );
  return rows[0]?.present === true;
}
