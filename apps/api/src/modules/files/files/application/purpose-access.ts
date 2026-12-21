import { sql } from 'drizzle-orm';
import type { ContextTransaction, GlobalScopeGrant } from '../../../../platform/index.js';

// The per-purpose upload rule (Milestone 1 task 6, security review S2): the
// route's rule core.file.upload says the caller may upload in the tenant at
// all; the purpose's `uploadPermissions` say for what. The caller must hold
// one of them on the path's tenant, through a current grant without object
// scope on that tenant, or on an ancestor when the role inherits down and
// the grant is not break-glass (the same reach as core.has_permission() and
// loadCallerAccess(), 02 D3, TEN-05). The grants come from the server-side
// caller context, never from the request (TEN-01).

/** True when a grant is current at `now` and covers the whole tenant. */
function current(grant: GlobalScopeGrant, now: Date): boolean {
  return (
    grant.status === 'approved' &&
    grant.revokedAt === null &&
    grant.scopeObjectId === null &&
    grant.validFrom.getTime() <= now.getTime() &&
    (grant.validTo === null || grant.validTo.getTime() > now.getTime())
  );
}

/** True when the caller holds one of `permissions` on `tenantId`. */
export async function holdsAnyPermission(
  tx: ContextTransaction,
  input: {
    readonly grants: readonly GlobalScopeGrant[];
    readonly tenantId: string;
    readonly permissions: readonly string[];
    readonly now: Date;
  },
): Promise<boolean> {
  const holding = input.grants.filter(
    (grant) =>
      current(grant, input.now) &&
      grant.role.permissions.some((code) => input.permissions.includes(code)),
  );
  if (holding.some((grant) => grant.tenantId === input.tenantId)) return true;
  const ancestors = [
    ...new Set(
      holding
        .filter((grant) => grant.role.inheritsDown && grant.kind !== 'break_glass')
        .map((grant) => grant.tenantId),
    ),
  ];
  if (ancestors.length === 0) return false;
  // core.tenant_closure is kind G: readable without a tenant scope (D2).
  const result = await tx.execute<{ covered: boolean }>(
    sql`SELECT EXISTS (
          SELECT 1 FROM core.tenant_closure c
           WHERE c.ancestor_id = ANY (${`{${ancestors.join(',')}}`}::uuid[])
             AND c.descendant_id = ${input.tenantId}::uuid) AS covered`,
  );
  return result.rows[0]?.covered === true;
}
