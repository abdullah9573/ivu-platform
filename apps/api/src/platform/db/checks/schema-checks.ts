import { MANAGED_SCHEMAS } from '../schemas.js';
import {
  SYSTEM_SCHEMA_FILTER,
  partmanPresent,
  type CheckFinding,
  type Queryable,
} from './check-support.js';

// The object checks of database design D1, D3 and D18 (threat model TOP-8):
// unmanaged objects, views, column classification and the reference-data
// child-row wall.

const CLASSIFICATION =
  /^class=(?:public|internal|confidential|pii|sensitive|exam_content)(?:[\s;]|$)/;

/**
 * D1: every table, view, sequence and function lives in a managed schema, so
 * the other checks see it. Objects that belong to an extension (pg_partman,
 * pgvector, btree_gist) and the migration history are not ours and are skipped.
 */
export async function checkUnmanagedObjects(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  // pg_partman keeps one empty template table per partition set in its own
  // schema (D10). It is skipped only while nobody but its owner has a grant.
  const templateFilter = (await partmanPresent(db))
    ? `AND NOT (c.oid IN (SELECT pg_catalog.to_regclass(pc.template_table)
                              FROM partman.part_config pc)
                  AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) a
                                   WHERE a.grantee <> c.relowner))`
    : '';
  const { rows } = await db.query<{ name: string; kind: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, 'relation' AS kind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
        AND ${SYSTEM_SCHEMA_FILTER} AND n.nspname <> ALL($1::text[])
        ${templateFilter}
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

/** The parents each refuse_late_child_row() looks up, and a finding per unreadable lookup. */
async function childRowParents(
  db: Queryable,
  schemas: readonly string[],
): Promise<{ parents: Set<string>; findings: CheckFinding[] }> {
  const { rows: functions } = await db.query<{ schema: string; source: string }>(
    `SELECT n.nspname AS schema, p.prosrc AS source
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proname = 'refuse_late_child_row' AND n.nspname = ANY ($1::text[])`,
    [schemas],
  );
  const parents = new Set<string>();
  const findings: CheckFinding[] = [];
  for (const fn of functions) {
    const calls = fn.source.match(/refdata_parent_is_new\s*\(/gi)?.length ?? 0;
    const parsed = [...fn.source.matchAll(/refdata_parent_is_new\('([a-z0-9_]+\.[a-z0-9_]+)'/g)];
    for (const match of parsed) parents.add(match[1]!);
    // A lookup the check cannot read is a finding, never a silent pass.
    if (parsed.length !== calls) {
      findings.push({
        check: 'refdata-parent-trigger',
        subject: `${fn.schema}.refuse_late_child_row()`,
        message: `${calls - parsed.length} refdata_parent_is_new() call(s) do not name the parent as a schema-qualified table literal such as curriculum.course_versions`,
      });
    }
  }
  return { parents, findings };
}

/**
 * The reference-data child-row wall (Milestone 1 task 1, fix rounds 2, 4
 * and 5, P-xmin, D9): every parent table that a module's
 * `<schema>.refuse_late_child_row()` looks up must have an enabled,
 * row-level INSERT `refdata_register_parent` trigger whose function lives
 * in the same schema, and every lookup must name its parent as a literal. Without it, no parent is ever recorded as new and every child
 * insert fails, or, worse, a registry in another schema would make one
 * transaction write two modules.
 */
export async function checkRefdataParentRegistration(
  db: Queryable,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const { parents, findings } = await childRowParents(db, schemas);
  if (parents.size === 0) return findings;
  const { rows: registered } = await db.query<{ name: string }>(
    `SELECT DISTINCT n.nspname || '.' || c.relname AS name
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_proc f ON f.oid = t.tgfoid
      WHERE f.proname = 'refdata_register_parent'
        AND f.pronamespace = c.relnamespace
        AND NOT t.tgisinternal
        AND t.tgenabled IN ('O', 'A')
        -- A row-level (bit 0) INSERT (bit 2) trigger: only that one sees
        -- every new parent row.
        AND (t.tgtype::integer & 1) = 1
        AND (t.tgtype::integer & 4) = 4
        -- No WHEN clause: WHEN (false) would let rows through unrecorded.
        AND t.tgqual IS NULL`,
  );
  const present = new Set(registered.map((row) => row.name));
  for (const parent of [...parents].sort()) {
    if (present.has(parent)) continue;
    findings.push({
      check: 'refdata-parent-trigger',
      subject: parent,
      message:
        'a child-row check looks this parent up, but it has no enabled row-level INSERT refdata_register_parent trigger of its own schema without a WHEN clause',
    });
  }
  return findings;
}
