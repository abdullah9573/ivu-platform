import type { Me, Membership, TenantType } from '@/features/auth/identity';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';

const TENANT: Record<PortalId, TenantType> = {
  student: 'hq',
  staff: 'hq',
  franchise: 'franchise',
  hq: 'hq',
};

/** One membership for a test person. */
export const membership = (
  portal: PortalId,
  permissions: string[] = permissionsFor(portal),
  tenantId = `t-${TENANT[portal]}`,
  tenantName = 'Example Tenant',
): Membership => ({
  tenantId,
  tenantType: TENANT[portal],
  tenantName,
  permissions,
  objectScopes: [],
});

/** Stores a preview session, as signing in would. */
export function signInAs(
  portal: PortalId = 'staff',
  {
    personId = 'p-test',
    permissions,
    memberships,
  }: { personId?: string; permissions?: string[]; memberships?: Membership[] } = {},
): Me {
  const me: Me = {
    personId,
    displayName: 'Example Person',
    memberships: memberships ?? [membership(portal, permissions)],
  };
  sessionStorage.setItem('ivu-session', JSON.stringify({ me, expiresAt: Date.now() + 60000 }));
  return me;
}
