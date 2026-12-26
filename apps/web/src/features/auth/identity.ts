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
    /**
     * The tenant's name and type (task 37b (a)), so a person without `core.tenant.read` still sees
     * which organisation a menu belongs to. Optional here only so older answers still parse.
     */
    tenantName?: string;
    tenantType?: TenantType;
    appliesTo: 'tenant' | 'subtree' | 'object';
    object: { type: ObjectType; id: string } | null;
    permissions: string[];
  }[];
  /**
   * The codes of the person's own (self-scope) grants, such as a student's or an applicant's, which
   * belong to no tenant. Optional here only so older answers still parse.
   */
  selfPermissions?: string[];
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
  /** The codes of the person's own (self-scope) grants, the web app's known ones only. */
  selfPermissions?: string[];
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
  // The contract's limits: a name of 1 to 200 characters (MeAccessSchema).
  if (
    value.tenantName !== undefined &&
    (!isString(value.tenantName) || value.tenantName.length === 0 || value.tenantName.length > 200)
  )
    return false;
  if (value.tenantType !== undefined && !TENANT_TYPES.includes(value.tenantType as string))
    return false;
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
  const self = value.selfPermissions;
  if (self !== undefined && (!Array.isArray(self) || !self.every(isString))) return null;
  return value as unknown as MeResponse;
}

/** True when a value is a tenant type the web app knows. */
export const isTenantType = (value: unknown): value is TenantType =>
  typeof value === 'string' && TENANT_TYPES.includes(value);

/** What the screens call a person whose `GET /v1/me` answer has no name. */
export const NO_NAME = 'Your account';

/**
 * Builds the screens' view of the person from `GET /v1/me`. Every place of one tenant (the tenant,
 * its subtree, or one object of it) adds its codes to that tenant; object scopes are kept so a
 * screen can show the objects, and the API checks each one. The person's own codes (`selfPermissions`,
 * a student's or applicant's) are kept apart, with no tenant. Codes the web app does not know are
 * dropped, so they never open a page (deny by default, SEC-02). The menus are a display aid: the
 * API decides every request (CONTRIBUTING.md section 4). A tenant's name and type come from the
 * answer's own access entries; `tenants` fills in only those an older answer leaves out.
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
  const labels = new Map(tenants);
  for (const place of response.access)
    if (place.tenantName && place.tenantType)
      labels.set(place.tenantId, { name: place.tenantName, type: place.tenantType });
  return {
    personId: response.personId,
    displayName: response.displayName?.trim() || NO_NAME,
    memberships: [...byTenant.entries()]
      .filter(([, entry]) => entry.codes.size > 0)
      .map(([tenantId, entry]) => ({
        tenantId,
        tenantType: labels.get(tenantId)?.type ?? null,
        tenantName: labels.get(tenantId)?.name ?? 'Your organisation',
        permissions: [...entry.codes].sort(),
        objectScopes: entry.scopes,
      })),
    selfPermissions: [
      ...new Set((response.selfPermissions ?? []).filter(isKnownPermission)),
    ].sort(),
  };
}

/**
 * The person's own codes as one place without a tenant (an empty id). The student portal and the
 * applicant pages use it: a student's or applicant's grants belong to the person, not to a tenant,
 * and their screens call `/v1/me` and `/v1/students/me` routes that name no tenant.
 */
export const ownPlaceOf = (me: Me): Membership[] =>
  me.selfPermissions?.length
    ? [
        {
          tenantId: '',
          tenantType: null,
          tenantName: 'Your record',
          permissions: me.selfPermissions,
          objectScopes: [],
        },
      ]
    : [];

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
