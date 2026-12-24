import { describeGrant, type GrantRow } from './check-support.js';
import type { ManifestTable } from './rls-manifest.js';

// The kind-specific rules of database design D2, part of the manifest check
// (manifest-checks.ts).

/** Roles that must never read restricted exam content (D2 kind Gx, D17). */
const EXAM_CONTENT_EXCLUDED_ROLES: readonly string[] = [
  'app_api',
  'app_ai_tutor',
  'app_reporting',
  'app_worker',
];
/** The only role that may read a table with a tenant-key exception (D3, R2-N1). */
const TENANT_KEY_EXCEPTION_READER = 'app_outbox_relay';
/** Kinds that must name their scope columns (D2). */
const KINDS_WITH_SCOPE: Readonly<Partial<Record<string, string>>> = {
  T: 'tenant_id',
  S: 'student_id',
  H: '',
  M: '',
  Pn: '',
  C: '',
};

/** One column of a table with its classification comment. */
export interface ColumnFact {
  readonly column: string;
  readonly comment: string | null;
}

/** One index of a table with its column order. */
export interface IndexFact {
  readonly index: string;
  readonly primary: boolean;
  readonly first_column: string | null;
  readonly columns: readonly string[];
}

/** One policy of a table. */
export interface PolicyFact {
  readonly policyname: string;
  readonly cmd: string;
  readonly roles: string[];
}

type AddFinding = (check: string, subject: string, message: string) => void;

function checkScopeColumns(
  entry: ManifestTable,
  columns: readonly ColumnFact[],
  add: AddFinding,
): void {
  const table = entry.table;
  const names = new Set(columns.map((column) => column.column));
  for (const column of entry.scopeColumns) {
    if (!names.has(column)) add('scope-columns', table, `scope column ${column} does not exist`);
  }
  const required = KINDS_WITH_SCOPE[entry.kind];
  if (required === undefined) return;
  if (entry.scopeColumns.length === 0) {
    add('scope-columns', table, `kind ${entry.kind} must name its scope columns`);
  } else if (required !== '' && !entry.scopeColumns.includes(required)) {
    add('scope-columns', table, `kind ${entry.kind} needs ${required} among its scope columns`);
  }
}

/** Kind T: every index leads with tenant_id, except a declared exception. */
function checkTenantKeys(
  entry: ManifestTable,
  indexes: readonly IndexFact[],
  grants: readonly GrantRow[],
  add: AddFinding,
): void {
  const table = entry.table;
  const exceptions = entry.tenantKeyExceptions ?? [];
  // An exception is valid only on exactly the declared columns, and only
  // while no role but the outbox relay can read the table (review R2-N1).
  if (exceptions.length > 0) {
    for (const grant of grants) {
      if (grant.privilege === 'SELECT' && grant.grantee !== TENANT_KEY_EXCEPTION_READER) {
        add(
          'tenant-key-exception',
          table,
          `${describeGrant(grant)}; a tenant-key exception needs a table only ${TENANT_KEY_EXCEPTION_READER} reads`,
        );
      }
    }
  }
  for (const index of indexes) {
    if (index.first_column === 'tenant_id') continue;
    const exception = exceptions.find((candidate) => candidate.index === index.index);
    if (
      exception !== undefined &&
      exception.columns.length === index.columns.length &&
      exception.columns.every((column, position) => index.columns[position] === column)
    ) {
      continue;
    }
    add(
      'tenant-key',
      table,
      `${index.primary ? 'primary key' : 'index'} ${index.index} does not start with tenant_id`,
    );
  }
}

/** Kind G: no pii, sensitive or exam_content column. */
function checkGlobalColumns(table: string, columns: readonly ColumnFact[], add: AddFinding) {
  for (const column of columns) {
    const level = /^class=(pii|sensitive|exam_content)\b/.exec(column.comment ?? '')?.[1];
    if (level !== undefined) {
      add('global-personal-data', table, `column ${column.column} is classified ${level}`);
    }
  }
}

/** Kind Gr: app roles get SELECT policies only. */
function checkRegistryPolicies(table: string, policies: readonly PolicyFact[], add: AddFinding) {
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
}

/**
 * Kind C (section-scoped, Milestone 2 task 13): the wall is the section, so
 * section_id is a scope column and an index leads with it (the policy's
 * "section_id = ANY (sections in scope)" is then an index condition).
 */
function checkSectionKeys(
  entry: ManifestTable,
  indexes: readonly IndexFact[],
  add: AddFinding,
): void {
  if (!entry.scopeColumns.includes('section_id')) {
    add('section-key', entry.table, 'a kind C table lists section_id among its scope columns');
  }
  if (!indexes.some((index) => index.first_column === 'section_id')) {
    add('section-key', entry.table, 'no index starts with section_id');
  }
}

/**
 * Kind-specific rules of D2: scope columns exist; T tables lead every index
 * (the primary key included) with tenant_id; S tables have an index leading
 * with student_id; C tables key on section_id; G tables hold no pii, sensitive or exam_content column;
 * Gx tables are never granted to the excluded roles; Gr tables give app roles
 * SELECT policies only.
 */
export function checkKind(
  entry: ManifestTable,
  columns: readonly ColumnFact[],
  indexes: readonly IndexFact[],
  policies: readonly PolicyFact[],
  grants: readonly GrantRow[],
  add: AddFinding,
): void {
  const table = entry.table;
  checkScopeColumns(entry, columns, add);
  switch (entry.kind) {
    case 'T':
      checkTenantKeys(entry, indexes, grants, add);
      break;
    case 'S':
      if (!indexes.some((index) => index.first_column === 'student_id')) {
        add('student-key', table, 'no index starts with student_id');
      }
      break;
    case 'C':
      checkSectionKeys(entry, indexes, add);
      break;
    case 'G':
      checkGlobalColumns(table, columns, add);
      break;
    case 'Gx':
      for (const grant of grants) {
        if (EXAM_CONTENT_EXCLUDED_ROLES.includes(grant.grantee)) {
          add('exam-content-grant', table, `${describeGrant(grant)} on restricted exam content`);
        }
      }
      break;
    case 'Gr':
      checkRegistryPolicies(table, policies, add);
      break;
    default:
      break;
  }
}
