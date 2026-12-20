/** The shape of `GET /v1/me` (milestone task 14). Identity only: no email and no role names. */
export type TenantType = 'hq' | 'region' | 'country' | 'master_franchise' | 'franchise' | 'centre';

/** A single object a permission is limited to, such as one exam sitting. */
export interface ObjectScope {
  type: string;
  id: string;
}

/** What one person may do in one tenant. */
export interface Membership {
  tenantId: string;
  tenantType: TenantType;
  tenantName: string;
  permissions: string[];
  objectScopes: ObjectScope[];
}

/** The signed-in person. */
export interface Me {
  personId: string;
  displayName: string;
  memberships: Membership[];
}

/** The permission codes a person holds in one tenant. Another tenant's codes never count. */
export const grantedIn = (me: Me, tenantId: string): string[] =>
  me.memberships.find((m) => m.tenantId === tenantId)?.permissions ?? [];

/** True when the person holds the code in that tenant. */
export const can = (me: Me, code: string, tenantId: string): boolean =>
  grantedIn(me, tenantId).includes(code);

/** Up to two initials for the avatar. */
export const initialsOf = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
