import { MANAGED_SCHEMAS } from '../schemas.js';
import { checkAuditProtections } from './audit-checks.js';
import type { CheckFinding, Queryable } from './check-support.js';
import {
  checkDefaultPrivileges,
  checkFunctionGrants,
  checkPublicAccess,
  checkSecurityDefinerFunctions,
  checkSequenceGrants,
  findChildPartitionGrants,
} from './grant-checks.js';
import { checkRlsManifest } from './manifest-checks.js';
import {
  checkAuditPartitionRetention,
  checkPartitionTruncateGuards,
  findPartitionShortfall,
} from './partition-checks.js';
import {
  checkBuiltinRoleMemberships,
  checkContextRoleSettings,
  checkFunctionOwnerRoles,
  checkLoginRoles,
} from './role-checks.js';
import {
  checkColumnClassification,
  checkRefdataParentRegistration,
  checkUnmanagedObjects,
  checkViews,
} from './schema-checks.js';
import {
  FUNCTION_GRANTS,
  POST_DEPLOY_FUNCTIONS,
  SEQUENCE_GRANTS,
  type ManifestTable,
} from './rls-manifest.js';

// Checks the live database against the rules of database design D2, D3, D17
// and D18 (threat model PG-1, PG-2, PG-5, PG-7, TOP-8). CI runs them on a
// database migrated from scratch (checks/database-checks.int.spec.ts);
// `findChildPartitionGrants` is also meant for the hourly scheduled job (D3).
// Each check returns findings; an empty list means the rule holds. This file
// is the checks' entry point: each group of checks lives in its own file
// next to it.

export type { CheckFinding, Queryable } from './check-support.js';
export { AUDIT_REQUIRED_TRIGGERS, checkAuditProtections } from './audit-checks.js';
export {
  checkDefaultPrivileges,
  checkFunctionGrants,
  checkPublicAccess,
  checkSecurityDefinerFunctions,
  checkSequenceGrants,
  findChildPartitionGrants,
} from './grant-checks.js';
export { checkRlsManifest } from './manifest-checks.js';
export {
  NO_RETENTION_PARTITION_SETS,
  checkAuditPartitionRetention,
  checkPartitionTruncateGuards,
  findLongTransactions,
  findPartitionShortfall,
} from './partition-checks.js';
export {
  checkBuiltinRoleMemberships,
  checkContextRoleSettings,
  checkFunctionOwnerRoles,
  checkLoginRoles,
} from './role-checks.js';
export {
  checkColumnClassification,
  checkRefdataParentRegistration,
  checkUnmanagedObjects,
  checkViews,
} from './schema-checks.js';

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
  /**
   * The migration phase just applied. Only after `pre` may a function this
   * release creates in its post phase be missing (POST_DEPLOY_FUNCTIONS);
   * unset means the strict rule.
   */
  readonly phase?: 'pre' | 'post' | 'all';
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
    ...(await findPartitionShortfall(db, { schemas })),
    ...(await checkPartitionTruncateGuards(db, schemas)),
    ...(await checkAuditPartitionRetention(db)),
    ...(await checkAuditProtections(db)),
    ...(await checkFunctionOwnerRoles(db)),
    ...(await checkFunctionGrants(
      db,
      FUNCTION_GRANTS,
      schemas,
      POST_DEPLOY_FUNCTIONS,
      options.phase,
    )),
    ...(await checkContextRoleSettings(db)),
    ...(await checkRefdataParentRegistration(db, schemas)),
  ];
}
