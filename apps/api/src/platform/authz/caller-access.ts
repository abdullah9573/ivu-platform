import { sql } from 'drizzle-orm';
import type { Database } from '../db/clients.js';
import type { GlobalScopeGrant } from '../db/context/global-scope.js';
import {
  withTransactionContext,
  type ContextTransaction,
} from '../db/context/transaction-context.js';

// The caller's access, loaded on the server (03-data-model 4.3 layer 1;
// TEN-01, TEN-04; threat model API-1, TOP-2, TOP-5; Milestone 0 task 12).
// Token -> account -> person (the sign-in guard) -> active memberships ->
// active, approved, unrevoked grants -> the tenant scope array from
// core.tenant_closure. Nothing here reads the request: a tenant id in a
// header, query or body can never widen or change the scope.
//
// The load runs on the `app_api` pool in a transaction whose context holds
// only the person (no tenants), so RLS lets it read just the person's own
// memberships and grants (self policies). The task-13 cache keeps the
// result for at most min(60 s, validUntil); until then every request loads
// it again, so an ended membership or a revoked grant stops at once.

/** One active staff membership of the caller. */
export interface CallerMembership {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly kind: string;
  readonly validTo: Date | null;
}

/** The caller's server-side access. */
export interface CallerAccess {
  readonly personId: string;
  readonly memberships: readonly CallerMembership[];
  /** Active, approved, unrevoked grants with their role flags (for D3 and task 13). */
  readonly grants: readonly GlobalScopeGrant[];
  /**
   * Tenants in scope: each membership's tenant, plus the whole subtree of a
   * tenant where the person holds a grant without object scope on a role
   * that inherits down (D3: "their subtree from core.tenant_closure"); a
   * break-glass grant never adds a subtree.
   */
  readonly tenantIds: readonly string[];
  /** The earliest end of any loaded membership or grant: the cache must expire by then (D16). */
  readonly validUntil: Date | null;
}

// Times are read as epoch milliseconds (float8), so the result does not
// depend on how the driver parses timestamptz.
interface MembershipRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  kind: string;
  valid_to_ms: number | null;
}

interface GrantRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  scope_object_id: string | null;
  kind: GlobalScopeGrant['kind'];
  status: GlobalScopeGrant['status'];
  revoked_at_ms: number | null;
  valid_from_ms: number;
  valid_to_ms: number | null;
  role_code: string;
  inherits_down: boolean;
  allows_global_scope: boolean;
  permissions: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thrown for a person id that is not a lower-case UUID. */
export class CallerAccessError extends Error {
  override readonly name = 'CallerAccessError';
}

/** The person's active memberships (validity by the database clock). */
async function activeMemberships(
  tx: ContextTransaction,
  personId: string,
): Promise<MembershipRow[]> {
  const memberships = await tx.execute<MembershipRow>(
    sql`SELECT m.tenant_id::text, m.id::text, m.kind,
               (extract(epoch FROM m.valid_to) * 1000)::float8 AS valid_to_ms
          FROM core.memberships m
         WHERE m.person_id = ${personId}::uuid
           AND m.status = 'active'
           AND m.valid_from <= now()
           AND (m.valid_to IS NULL OR m.valid_to > now())
         ORDER BY m.tenant_id, m.id`,
  );
  return memberships.rows;
}

/** The person's grants that give authority now, with their roles' current permissions. */
async function activeGrants(tx: ContextTransaction, personId: string): Promise<GrantRow[]> {
  const grants = await tx.execute<GrantRow>(
    sql`SELECT g.id::text, g.tenant_id::text, g.scope_object_id::text, g.kind, g.status,
               (extract(epoch FROM g.revoked_at) * 1000)::float8 AS revoked_at_ms,
               (extract(epoch FROM g.valid_from) * 1000)::float8 AS valid_from_ms,
               (extract(epoch FROM g.valid_to) * 1000)::float8 AS valid_to_ms,
               r.code AS role_code, r.inherits_down, r.allows_global_scope,
               -- The role's current permissions (the same aggregate as
               -- core.authz_grant_facts): the policy guard sends only the
               -- grants that hold the route's permission to OpenFGA, so a
               -- catalog change applies within the context lifetime
               -- (task 13 review S1, B1).
               coalesce((SELECT array_agg(rp.permission_code ORDER BY rp.permission_code)
                           FROM core.role_permissions rp
                          WHERE rp.role_id = r.id), '{}'::text[]) AS permissions
          FROM core.role_grants g
          JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
          JOIN core.roles r ON r.id = g.role_id
         WHERE m.person_id = ${personId}::uuid
           AND m.status = 'active'
           AND m.valid_from <= now()
           AND (m.valid_to IS NULL OR m.valid_to > now())
           AND g.status = 'approved'
           AND g.revoked_at IS NULL
           AND g.valid_from <= now()
           AND (g.valid_to IS NULL OR g.valid_to > now())
           AND r.status = 'active'
           -- Under a pending (confirmed) suspected-takeover removal, every
           -- grant but a learner's (role scope self) gives no authority
           -- (Milestone 1 task 4, S4; FMS-08, REG-06).
           AND NOT (r.scope_level <> 'self'
                    AND core.privileged_grants_suspended(${personId}::uuid))
         ORDER BY g.tenant_id, g.id`,
  );
  return grants.rows;
}

/** The tenants below the grants that inherit down (a break-glass grant never does). */
async function inheritedSubtree(
  tx: ContextTransaction,
  grants: readonly GrantRow[],
): Promise<string[]> {
  const inheriting = [
    ...new Set(
      grants
        // A break-glass grant covers only its own tenant (02 D3, TEN-05; review B1).
        .filter(
          (grant) =>
            grant.inherits_down && grant.scope_object_id === null && grant.kind !== 'break_glass',
        )
        .map((grant) => grant.tenant_id),
    ),
  ];
  return inheriting.length === 0
    ? []
    : (
        await tx.execute<{ id: string }>(
          sql`SELECT DISTINCT c.descendant_id::text AS id FROM core.tenant_closure c
                 WHERE c.ancestor_id = ANY (${`{${inheriting.join(',')}}`}::uuid[])`,
        )
      ).rows.map((row) => row.id);
}

/** The loaded rows as the caller's access. */
function toCallerAccess(
  personId: string,
  memberships: readonly MembershipRow[],
  grants: readonly GrantRow[],
  subtree: readonly string[],
): CallerAccess {
  const tenantIds = [...new Set([...memberships.map((row) => row.tenant_id), ...subtree])].sort();
  const ends = [
    ...memberships.map((row) => row.valid_to_ms),
    ...grants.map((row) => row.valid_to_ms),
  ].filter((end): end is number => end !== null);
  return {
    personId,
    memberships: memberships.map((row) => ({
      tenantId: row.tenant_id,
      membershipId: row.id,
      kind: row.kind,
      validTo: dateOrNull(row.valid_to_ms),
    })),
    grants: grants.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      scopeObjectId: row.scope_object_id,
      kind: row.kind,
      status: row.status,
      revokedAt: dateOrNull(row.revoked_at_ms),
      validFrom: new Date(row.valid_from_ms),
      validTo: dateOrNull(row.valid_to_ms),
      role: {
        code: row.role_code,
        inheritsDown: row.inherits_down,
        allowsGlobalScope: row.allows_global_scope,
        permissions: row.permissions,
      },
    })),
    tenantIds,
    validUntil: ends.length === 0 ? null : new Date(Math.min(...ends)),
  };
}

/**
 * Loads the caller's memberships, grants and tenant scope.
 * @param db The `app_api` writer (never a replica: a revocation must be seen at once, D21).
 * @param personId From the verified principal (the sign-in guard), never from the client.
 */
export async function loadCallerAccess(db: Database, personId: string): Promise<CallerAccess> {
  if (!UUID.test(personId)) throw new CallerAccessError('personId must be a lower-case UUID');
  return withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, async (tx) => {
    // Validity is compared with the database clock in every query, so the
    // whole load agrees on "now".
    const memberships = await activeMemberships(tx, personId);
    const grants = await activeGrants(tx, personId);
    const subtree = await inheritedSubtree(tx, grants);
    return toCallerAccess(personId, memberships, grants, subtree);
  });
}

function dateOrNull(milliseconds: number | null): Date | null {
  return milliseconds === null ? null : new Date(milliseconds);
}
