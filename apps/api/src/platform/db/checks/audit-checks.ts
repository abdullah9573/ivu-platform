import type { CheckFinding, Queryable } from './check-support.js';

// The audit protections of database design D8 and D12 (threat model AUD-1,
// AUD-2, AUD-3): the runtime backstop of the AUDIT_SCHEMA migration rule.

/** Triggers every audit table must carry, enabled (D8, D12). */
export const AUDIT_REQUIRED_TRIGGERS: Readonly<Record<string, readonly string[]>> = {
  'audit.events': ['events_insert_guard', 'append_only_row', 'append_only_truncate'],
  'audit.chain_entries': ['append_only_row', 'append_only_truncate'],
  'audit.seals': ['append_only_row', 'append_only_truncate'],
  'audit.verifications': ['append_only_row', 'append_only_truncate'],
  'audit.detail_schemas': ['append_only_row', 'append_only_truncate'],
};

/** Every required trigger exists, and no audit trigger is disabled. */
async function checkAuditTriggers(
  db: Queryable,
  required: Readonly<Record<string, readonly string[]>>,
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const { rows: triggers } = await db.query<{ name: string; trigger: string; enabled: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, t.tgname AS trigger, t.tgenabled::text AS enabled
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'audit' AND NOT t.tgisinternal
      ORDER BY 1, 2`,
  );
  for (const [table, names] of Object.entries(required)) {
    for (const name of names) {
      if (!triggers.some((row) => row.name === table && row.trigger === name)) {
        // A missing trigger is reported once; its mode cannot be checked.
        findings.push({
          check: 'audit-trigger',
          subject: table,
          message: `trigger ${name} is missing`,
        });
      }
    }
  }
  // Only 'O' (origin and local, the default) and 'A' (always) fire in normal
  // sessions; 'D' (disabled) and 'R' (replica only) do not.
  const reported = new Set<string>();
  for (const row of triggers) {
    if (row.enabled !== 'O' && row.enabled !== 'A' && !reported.has(`${row.name} ${row.trigger}`)) {
      reported.add(`${row.name} ${row.trigger}`);
      findings.push({
        check: 'audit-trigger',
        subject: row.name,
        message: `trigger ${row.trigger} does not fire in normal sessions (mode ${row.enabled})`,
      });
    }
  }
  return findings;
}

/**
 * Threat model AUD-1, AUD-2, AUD-3: the runtime backstop of the AUDIT_SCHEMA
 * migration rule. Every required audit trigger exists and is enabled; no
 * trigger on an audit table or any of its partitions is disabled; every audit
 * table has ENABLE and FORCE ROW LEVEL SECURITY. Skipped when the audit
 * schema does not exist.
 */
export async function checkAuditProtections(
  db: Queryable,
  required: Readonly<Record<string, readonly string[]>> = AUDIT_REQUIRED_TRIGGERS,
): Promise<CheckFinding[]> {
  const { rows: schema } = await db.query<{ present: boolean }>(
    "SELECT pg_catalog.to_regnamespace('audit') IS NOT NULL AS present",
  );
  if (schema[0]?.present !== true) return [];
  const findings = await checkAuditTriggers(db, required);
  const { rows: tables } = await db.query<{ name: string; enabled: boolean; forced: boolean }>(
    `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled,
            c.relforcerowsecurity AS forced
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'audit' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      ORDER BY 1`,
  );
  for (const table of tables) {
    if (!table.enabled || !table.forced) {
      findings.push({
        check: 'audit-rls',
        subject: table.name,
        message: 'every audit table needs ENABLE and FORCE ROW LEVEL SECURITY',
      });
    }
  }
  return findings;
}
