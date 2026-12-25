import { MIGRATOR_ROLE } from '../roles.js';
import { MANAGED_SCHEMAS } from '../schemas.js';
import {
  describeGrant,
  grantsSql,
  type CheckFinding,
  type GrantRow,
  type Queryable,
} from './check-support.js';
import { checkKind, type ColumnFact, type IndexFact, type PolicyFact } from './kind-checks.js';
import { KINDS_WITHOUT_RLS, RLS_MANIFEST, type ManifestTable } from './rls-manifest.js';

// The RLS manifest check of database design D2 and D3 (threat model PG-1):
// the live tables, policies and grants against rls-manifest.ts.

const WRITE_PRIVILEGES = new Set(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']);
const REFERENCE_WRITERS = new Set(['app_refdata_sync', MIGRATOR_ROLE]);

/**
 * Login roles of the AI services, which may write only `ai` tables: no AI
 * process writes a grade, fee, admission decision, award or financial record
 * ("AI proposes, services decide"; SRS §2, §18; Milestone 2 task 17).
 */
export const AI_SCHEMA_ONLY_WRITERS: readonly string[] = [
  'app_ai_gateway',
  'app_ai_tutor',
  'app_ai_ingest',
];

const POLICY_COMMAND_PRIVILEGE: Readonly<Record<string, string>> = {
  SELECT: 'SELECT',
  INSERT: 'INSERT',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
};

/** Adds one finding of `check` about `subject`. */
type AddFinding = (check: string, subject: string, message: string) => void;

interface TableRow {
  name: string;
  owner: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
  relispartition: boolean;
}

/** A policy row, named by its table. */
interface TablePolicy extends PolicyFact {
  name: string;
}

/** What the manifest check reads from the catalog. */
interface ManifestFacts {
  readonly tables: TableRow[];
  readonly policies: TablePolicy[];
  readonly grants: GrantRow[];
  readonly columns: (ColumnFact & { name: string })[];
  readonly indexes: (IndexFact & { name: string })[];
}

async function tableGrants(db: Queryable, schemas: readonly string[]): Promise<GrantRow[]> {
  const { rows } = await db.query<GrantRow>(
    grantsSql("c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = ANY($1::text[])"),
    [schemas],
  );
  return rows;
}

async function tablesAndPolicies(
  db: Queryable,
  schemas: readonly string[],
): Promise<{ tables: TableRow[]; policies: TablePolicy[] }> {
  const { rows: tables } = await db.query<TableRow>(
    `SELECT n.nspname || '.' || c.relname AS name, pg_catalog.pg_get_userbyid(c.relowner) AS owner,
            c.relrowsecurity, c.relforcerowsecurity, c.relispartition
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])`,
    [schemas],
  );
  const { rows: policies } = await db.query<TablePolicy>(
    `SELECT schemaname || '.' || tablename AS name, policyname, cmd, roles::text[] AS roles
       FROM pg_catalog.pg_policies
      WHERE schemaname = ANY($1::text[])`,
    [schemas],
  );
  return { tables, policies };
}

async function columnsAndIndexes(
  db: Queryable,
  schemas: readonly string[],
): Promise<Pick<ManifestFacts, 'columns' | 'indexes'>> {
  const { rows: columns } = await db.query<ColumnFact & { name: string }>(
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
  const { rows: indexes } = await db.query<IndexFact & { name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, ic.relname AS index, i.indisprimary AS primary,
            (SELECT a.attname FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) AS first_column,
            ARRAY(SELECT a.attname::text
                    FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k (attnum, position)
                    JOIN pg_catalog.pg_attribute a
                      ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                   ORDER BY k.position) AS columns
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])
      ORDER BY i.indisprimary DESC, ic.relname`,
    [schemas],
  );
  return { columns, indexes };
}

async function manifestFacts(db: Queryable, schemas: readonly string[]): Promise<ManifestFacts> {
  const { tables, policies } = await tablesAndPolicies(db, schemas);
  const grants = await tableGrants(db, schemas);
  return { tables, policies, grants, ...(await columnsAndIndexes(db, schemas)) };
}

/** A kind that needs RLS has it enabled and forced, with at least one policy. */
function checkTableRls(
  entry: ManifestTable,
  table: TableRow,
  policies: readonly TablePolicy[],
  add: AddFinding,
): void {
  if (KINDS_WITHOUT_RLS.includes(entry.kind)) return;
  if (!table.relrowsecurity || !table.relforcerowsecurity) {
    add(
      'rls-not-forced',
      table.name,
      `kind ${entry.kind} needs ENABLE and FORCE ROW LEVEL SECURITY`,
    );
  }
  if (policies.length === 0) {
    add('rls-no-policy', table.name, `kind ${entry.kind} needs at least one policy`);
  }
}

/** One role of one policy: named, and backed by a grant the manifest lists. */
function checkPolicyRole(
  entry: ManifestTable,
  table: TableRow,
  policy: TablePolicy,
  role: string,
  add: AddFinding,
): void {
  if (role === 'public') {
    add('policy-without-role', table.name, `policy ${policy.policyname} has no TO role`);
    return;
  }
  const privilege = POLICY_COMMAND_PRIVILEGE[policy.cmd];
  // A policy for the table owner is allowed only where the manifest
  // entry names the command in ownerPolicies (a forced table that
  // reviewed migrations write, such as audit.detail_schemas).
  if (role === MIGRATOR_ROLE && table.owner === MIGRATOR_ROLE) {
    if (privilege !== undefined && (entry.ownerPolicies ?? []).includes(privilege as never)) {
      return;
    }
    add(
      'policy-not-in-manifest',
      table.name,
      `policy ${policy.policyname} is for the owner ${role} ${policy.cmd}, which ownerPolicies does not list`,
    );
    return;
  }
  // A column-level grant also backs a policy (audit writers get INSERT
  // on every column except the ones set only by defaults, D12).
  const granted =
    privilege !== undefined &&
    ((entry.grants[role] ?? []).includes(privilege as never) ||
      Object.values(entry.columnGrants?.[role] ?? {}).some((privileges) =>
        privileges.includes(privilege as never),
      ));
  if (privilege !== undefined && !granted) {
    add(
      'policy-not-in-manifest',
      table.name,
      `policy ${policy.policyname} is for ${role} ${policy.cmd}, which the manifest does not grant`,
    );
  }
}

/** No FOR ALL policy, and every policy role is named and granted. */
function checkPolicies(
  entry: ManifestTable,
  table: TableRow,
  policies: readonly TablePolicy[],
  add: AddFinding,
): void {
  for (const policy of policies) {
    if (policy.cmd === 'ALL') {
      add('policy-for-all', table.name, `policy ${policy.policyname} is FOR ALL`);
    }
    for (const role of policy.roles) checkPolicyRole(entry, table, policy, role, add);
  }
}

/** The grant is listed, and a write on an R or scope-defining table is the right role's. */
function checkGrant(entry: ManifestTable, tableName: string, grant: GrantRow, add: AddFinding) {
  if (grant.column === null) {
    if (!(entry.grants[grant.grantee] ?? []).includes(grant.privilege as never)) {
      add(
        'grant-not-in-manifest',
        tableName,
        `${describeGrant(grant)}, which the manifest does not list`,
      );
    }
  } else if (
    !(entry.columnGrants?.[grant.grantee]?.[grant.column] ?? []).includes(grant.privilege as never)
  ) {
    add(
      'column-grant-not-in-manifest',
      tableName,
      `${describeGrant(grant)}, which the manifest does not list`,
    );
  }
  const writes = WRITE_PRIVILEGES.has(grant.privilege);
  if (entry.kind === 'R' && writes && !REFERENCE_WRITERS.has(grant.grantee)) {
    add(
      'reference-write-grant',
      tableName,
      `${describeGrant(grant)} on a reference table; only app_refdata_sync writes R tables`,
    );
  }
  if (writes && AI_SCHEMA_ONLY_WRITERS.includes(grant.grantee) && !tableName.startsWith('ai.')) {
    add(
      'ai-write-outside-ai',
      tableName,
      `${describeGrant(grant)}; an AI service role writes only ai tables (SRS §18)`,
    );
  }
  if (
    entry.scopeDefining !== undefined &&
    writes &&
    grant.grantee !== entry.scopeDefining.functionOwner
  ) {
    add(
      'scope-defining-write-grant',
      tableName,
      `${describeGrant(grant)}; only ${entry.scopeDefining.functionOwner} writes this scope-defining table`,
    );
  }
}

/** Every rule of one listed table. */
function checkTable(entry: ManifestTable, table: TableRow, facts: ManifestFacts, add: AddFinding) {
  const tablePolicies = facts.policies.filter((policy) => policy.name === table.name);
  const tableGrantRows = facts.grants.filter((grant) => grant.name === table.name);
  checkTableRls(entry, table, tablePolicies, add);
  checkPolicies(entry, table, tablePolicies, add);
  checkKind(
    entry,
    facts.columns.filter((column) => column.name === table.name),
    facts.indexes.filter((index) => index.name === table.name),
    tablePolicies,
    tableGrantRows,
    add,
  );
  for (const grant of tableGrantRows) checkGrant(entry, table.name, grant, add);
}

/**
 * D2 / D3 manifest check: every table is listed with its kind; RLS, FORCE and
 * at least one policy where the kind needs it; no FOR ALL policy and no
 * policy without a role; no grant or policy the manifest does not list;
 * reference (R) tables written only by app_refdata_sync; scope-defining
 * tables written only by their function owner; AI service roles write only
 * ai tables.
 */
export async function checkRlsManifest(
  db: Queryable,
  manifest: readonly ManifestTable[] = RLS_MANIFEST,
  schemas: readonly string[] = MANAGED_SCHEMAS,
): Promise<CheckFinding[]> {
  const findings: CheckFinding[] = [];
  const add: AddFinding = (check, subject, message) => {
    findings.push({ check, subject, message });
  };
  const facts = await manifestFacts(db, schemas);
  const entries = new Map(manifest.map((entry) => [entry.table, entry]));
  const parents = facts.tables.filter((table) => !table.relispartition);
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
    checkTable(entry, table, facts, add);
  }
  return findings;
}
