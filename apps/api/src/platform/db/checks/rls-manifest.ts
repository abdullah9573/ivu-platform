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
// Milestone 0 task 7 creates no tables yet, so the list is empty. Task 8 adds
// the first entries (`ref.*`, `core.tenants`, the tenant tree).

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

export const RLS_MANIFEST: readonly ManifestTable[] = [];

/**
 * Every grant on a sequence in a managed schema, per sequence and role.
 * Surrogate keys are UUIDv7, so sequences are rare (student numbers, D1).
 */
export const SEQUENCE_GRANTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {};
