// The reviewed RLS manifest (database design D2, D3; threat model PG-1). Every
// table in a managed schema (schemas.ts) must be listed here with its kind
// and the exact grants each role has. The database checks fail on any table,
// grant or policy that this list does not explain.
//
// Kinds (D2): R global reference, G global HQ-operational, Gr global registry
// with RLS, Gx restricted exam content, C section-scoped, T tenant-owned,
// S student-keyed academic, H HQ-owned with a handling tenant, M mixed tenant
// and student, Pn person-keyed.
//
// Task 8 adds the first entries: `ref.*` and the tenant tree. Every later
// table adds its own entry in the same pull request as its migration.

export const TABLE_KINDS = ['R', 'G', 'Gr', 'Gx', 'C', 'T', 'S', 'H', 'M', 'Pn'] as const;
export type TableKind = (typeof TABLE_KINDS)[number];

/** Kinds that need no RLS (D2): access is controlled by table grants alone. */
export const KINDS_WITHOUT_RLS: readonly TableKind[] = ['R', 'G', 'Gx'];

export const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
export type TablePrivilege = (typeof TABLE_PRIVILEGES)[number];

export interface ManifestTable {
  /** Schema-qualified name, for example `core.tenants`. */
  readonly table: string;
  readonly kind: TableKind;
  /**
   * Columns that decide who may see a row (D2): `tenant_id` for T,
   * `student_id` for S, the person or handling-tenant columns for H, M, Pn
   * and C. Empty for R, G, Gr and Gx unless a policy reads a column.
   */
  readonly scopeColumns: readonly string[];
  /**
   * Set when this release's post-deploy migration drops the table (expand
   * and contract, D20). The entry then passes whether or not the table
   * exists; while it exists, every RLS, policy, grant and classification
   * rule still applies to it. Remove the entry in the next release.
   */
  readonly dropping?: boolean;
  /**
   * Set for the four scope-defining tables (D2): only this NOLOGIN function
   * owner role may write them.
   */
  readonly scopeDefining?: { readonly functionOwner: string };
  /**
   * Every grant on the table, per role (the owner app_migrator excluded). A
   * policy for a role and command is valid only if the grant is listed.
   */
  readonly grants: Readonly<Record<string, readonly TablePrivilege[]>>;
  /**
   * Column-level grants (`GRANT SELECT (col) ON t TO role`), per role and
   * column. Each must be listed here; on a child partition they are never
   * allowed (D3).
   */
  readonly columnGrants?: Readonly<
    Record<string, Readonly<Record<string, readonly TablePrivilege[]>>>
  >;
}

/** The NOLOGIN owner of core.create_tenant() and core.reparent_tenant(). */
const TENANCY_OWNER = 'fn_core_tenancy';

export const RLS_MANIFEST: readonly ManifestTable[] = [
  // Global reference data (D2 kind R): app roles read, app_refdata_sync writes.
  {
    table: 'ref.currencies',
    kind: 'R',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      app_worker: ['SELECT'],
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
    },
  },
  {
    table: 'ref.countries',
    kind: 'R',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      app_worker: ['SELECT'],
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
      [TENANCY_OWNER]: ['SELECT'],
    },
  },
  // The tenant registry (Gr) and the tree (G, scope-defining). App roles
  // read; only the function owner writes (D3 protected write paths).
  {
    table: 'core.tenants',
    kind: 'Gr',
    scopeColumns: ['id'],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT'],
    },
  },
  {
    table: 'core.tenant_parents',
    kind: 'G',
    scopeColumns: [],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT'],
    },
    // A parent row is only ever closed (review N-1).
    columnGrants: { [TENANCY_OWNER]: { valid_to: ['UPDATE'] } },
  },
  {
    table: 'core.tenant_closure',
    kind: 'G',
    scopeColumns: [],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT', 'DELETE'],
    },
  },
];

/**
 * Every grant on a sequence in a managed schema, per sequence and role.
 * Surrogate keys are UUIDv7, so sequences are rare (student numbers, D1).
 */
export const SEQUENCE_GRANTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {};

/** Every D17 login role, for functions that policies call. */
const ALL_LOGIN_ROLES = [
  'app_api',
  'app_api_hq',
  'app_worker',
  'app_ai_gateway',
  'app_ai_tutor',
  'app_ai_grader',
  'app_scoring',
  'app_ai_ingest',
  'app_outbox_relay',
  'app_audit_sealer',
  'app_audit_reader',
  'app_reporting',
  'app_consistency',
  'app_refdata_sync',
] as const;

/**
 * Every function in a managed schema and the exact roles with EXECUTE
 * (review SF-2, SEC-N4), keyed `schema.name(argument types)`. The database
 * checks compare this with pg_proc.proacl after every migration phase: an
 * unlisted function, an extra grantee or a stale entry fails. PUBLIC never
 * appears (checked separately); the owner is implied.
 */
export const FUNCTION_GRANTS: Readonly<Record<string, readonly string[]>> = {
  'app.uuidv7()': [...ALL_LOGIN_ROLES, TENANCY_OWNER],
  'app.tenant_ids()': [...ALL_LOGIN_ROLES, TENANCY_OWNER],
  'app.person_id()': [...ALL_LOGIN_ROLES, TENANCY_OWNER],
  'app.scope_all()': [...ALL_LOGIN_ROLES, TENANCY_OWNER],
  'app.hq_tenant_id()': [...ALL_LOGIN_ROLES, TENANCY_OWNER],
  // A trigger function: triggers run it without an EXECUTE check.
  'app.refuse_tenant_key_change()': [],
  'core.tenant_parent_type_allowed(text, text)': [TENANCY_OWNER],
  'core.create_tenant(text, uuid, text, text, uuid, text, text, text)': ['app_api_hq'],
  'core.reparent_tenant(uuid, uuid, timestamp with time zone)': ['app_api_hq'],
};
