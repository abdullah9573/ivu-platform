import { isKnownPermission } from './permissions';

/** A kind of tenant (`packages/contracts/src/tenancy/tenants.ts`). */
export type TenantType = 'hq' | 'region' | 'country' | 'master_franchise' | 'franchise' | 'centre';

const TENANT_TYPES: readonly string[] = [
  'hq',
  'region',
  'country',
  'master_franchise',
  'franchise',
  'centre',
];

/** The kinds of object a grant may be limited to (`MeAccessSchema` in `@ivu/contracts`). */
export type ObjectType = 'course_offering' | 'section' | 'assessment_delivery' | 'exam_sitting';

const OBJECT_TYPES: readonly string[] = [
  'course_offering',
  'section',
  'assessment_delivery',
  'exam_sitting',
];

/** A single object a permission is limited to, such as one exam sitting. */
export interface ObjectScope {
  type: string;
  id: string;
}

/**
 * The answer of `GET /v1/me`, as `packages/contracts/src/identity/me.ts` defines it (the API owns
 * the contract). Kept as a type here because the web app builds without the contracts package's
 * build output; `parseMeResponse` checks the shape at run time.
 */
export interface MeResponse {
  personId: string;
  displayName: string | null;
  memberships: {
    membershipId: string;
    tenantId: string;
    kind: 'staff' | 'contractor' | 'owner';
    validTo: string | null;
  }[];
  access: {
    tenantId: string;
    appliesTo: 'tenant' | 'subtree' | 'object';
    object: { type: ObjectType; id: string } | null;
    permissions: string[];
  }[];
}

/** What one person may do in one tenant, as the screens use it. */
export interface Membership {
  tenantId: string;
  /** Null while `GET /v1/me` does not say it and the person may not read the tenant. */
  tenantType: TenantType | null;
  tenantName: string;
  permissions: string[];
  objectScopes: ObjectScope[];
}

/** The signed-in person. Identity only: no email and no role names. */
export interface Me {
  personId: string;
  displayName: string;
  memberships: Membership[];
}

/** A tenant's name and type, from `GET /v1/tenants/{id}` where the person may read it. */
export interface TenantLabel {
  name: string;
  type: TenantType;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function isAccess(value: unknown): value is MeResponse['access'][number] {
  if (!isRecord(value) || !isString(value.tenantId)) return false;
  if (!['tenant', 'subtree', 'object'].includes(value.appliesTo as string)) return false;
  if (!Array.isArray(value.permissions) || !value.permissions.every(isString)) return false;
  if (value.appliesTo === 'object') {
    return (
      isRecord(value.object) &&
      OBJECT_TYPES.includes(value.object.type as string) &&
      isString(value.object.id)
    );
  }
  return value.object === null;
}

function isMembership(value: unknown): value is MeResponse['memberships'][number] {
  return (
    isRecord(value) &&
    isString(value.membershipId) &&
    isString(value.tenantId) &&
    ['staff', 'contractor', 'owner'].includes(value.kind as string) &&
    isStringOrNull(value.validTo)
  );
}

/**
 * The `GET /v1/me` answer, or null when it is not the contract's shape. A wrong answer signs the
 * person out rather than guessing what they may see.
 */
export function parseMeResponse(value: unknown): MeResponse | null {
  if (!isRecord(value)) return null;
  if (!isString(value.personId) || !isStringOrNull(value.displayName)) return null;
  if (typeof value.displayName === 'string' && value.displayName.length > 200) return null;
  if (!Array.isArray(value.memberships) || !value.memberships.every(isMembership)) return null;
  if (!Array.isArray(value.access) || !value.access.every(isAccess)) return null;
  return value as unknown as MeResponse;
}

/** True when a value is a tenant type the web app knows. */
export const isTenantType = (value: unknown): value is TenantType =>
  typeof value === 'string' && TENANT_TYPES.includes(value);

// TODO(M1-37b): GET /v1/me must include the self-scope roles of students and applicants
// (`sis.record.read_own`, `admissions.application.write_own`), or their menus stay empty.
/**
 * Builds the screens' view of the person from `GET /v1/me`. Every place of one tenant (the tenant,
 * its subtree, or one object of it) adds its codes to that tenant; object scopes are kept so a
 * screen can show the objects, and the API checks each one. Codes the web app does not know are
 * dropped, so they never open a page (deny by default, SEC-02). The menus are a display aid: the
 * API decides every request (CONTRIBUTING.md section 4).
 */
export function meFromResponse(
  response: MeResponse,
  tenants: ReadonlyMap<string, TenantLabel> = new Map(),
): Me {
  const byTenant = new Map<string, { codes: Set<string>; scopes: ObjectScope[] }>();
  for (const place of response.access) {
    const entry = byTenant.get(place.tenantId) ?? { codes: new Set<string>(), scopes: [] };
    for (const code of place.permissions) if (isKnownPermission(code)) entry.codes.add(code);
    if (place.object) entry.scopes.push({ type: place.object.type, id: place.object.id });
    byTenant.set(place.tenantId, entry);
  }
  return {
    personId: response.personId,
    displayName: response.displayName?.trim() || 'Your account',
    memberships: [...byTenant.entries()]
      .filter(([, entry]) => entry.codes.size > 0)
      .map(([tenantId, entry]) => ({
        tenantId,
        tenantType: tenants.get(tenantId)?.type ?? null,
        tenantName: tenants.get(tenantId)?.name ?? 'Your organisation',
        permissions: [...entry.codes].sort(),
        objectScopes: entry.scopes,
      })),
  };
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
