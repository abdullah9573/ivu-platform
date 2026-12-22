import type { MeAccess, MeResponse } from '@ivu/contracts';
import { TenantTypeSchema } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type CallerAccess,
  type Database,
} from '../../../../platform/index.js';

// GET /v1/me (Milestone 0 task 14; decision log 2026-12-18; data model 4.3;
// threat model API-1, TOP-8). Everything comes from the caller's server-side
// context that the policy guard loaded (loadCallerAccess through the signed
// cache, at most 60 s old): never from token claims or request input, so a
// forged tenant header changes nothing, and a revoked grant or an ended
// membership is gone once the context reloads. Only the caller's own data:
// their person id, their memberships and the permission codes of their own
// grants. No personal data is decrypted here, so `displayName` is null; the
// route fills in the caller's own name (display-name.ts, Q-11).
//
// Milestone 1 task 37b adds (a) each access entry's tenant name and type,
// read in the caller's own tenant scope (only tenants they hold a grant in),
// and (c) `selfPermissions`, the codes of the self-scope roles that apply to
// the caller (data model 4.4: students and applicants act through self
// scope, never through a tenant membership). Both are display aids: every
// route still checks its own rule.

type Place = Omit<MeAccess, 'permissions' | 'tenantName' | 'tenantType'>;
type TenantType = MeAccess['tenantType'];

type ObjectType = NonNullable<MeAccess['object']>['type'];

const OBJECT_TYPES: readonly string[] = [
  'course_offering',
  'section',
  'assessment_delivery',
  'exam_sitting',
];

/**
 * The object type of each object-scoped role the caller holds (kind R, the
 * role catalog). Read only when the caller has an object-scoped grant.
 */
async function objectTypes(
  db: Database,
  personId: string,
  roleCodes: readonly string[],
): Promise<Map<string, ObjectType>> {
  if (roleCodes.length === 0) return new Map();
  const rows = await withTransactionContext(
    db,
    { tenantIds: [], personId, scopeAll: false },
    async (tx) =>
      (
        await tx.execute<{ code: string; object_scope_type: string | null }>(
          // The codes travel as one bound array parameter (review N4).
          sql`SELECT r.code, r.object_scope_type FROM core.roles r
               WHERE r.code = ANY (${sql.param([...roleCodes])}::text[])`,
        )
      ).rows,
  );
  const result = new Map<string, ObjectType>();
  for (const row of rows) {
    if (row.object_scope_type !== null && OBJECT_TYPES.includes(row.object_scope_type)) {
      result.set(row.code, row.object_scope_type as ObjectType);
    }
  }
  return result;
}

/**
 * The name and type of each tenant the caller holds a grant in, read in the
 * caller's own tenant scope (RLS on core.tenants: `id = ANY(app.tenant_ids())`),
 * so no other tenant can ever be named here (TEN-01).
 */
async function tenantLabels(
  db: Database,
  access: CallerAccess,
  tenantIds: readonly string[],
): Promise<Map<string, { name: string; type: TenantType }>> {
  if (tenantIds.length === 0) return new Map();
  const rows = await withTransactionContext(
    db,
    { tenantIds: [...access.tenantIds], personId: access.personId, scopeAll: false },
    async (tx) =>
      (
        await tx.execute<{ id: string; name: string; type: string }>(
          sql`SELECT t.id::text, t.name, t.type FROM core.tenants t
               WHERE t.id = ANY (${sql.param([...tenantIds])}::uuid[])`,
        )
      ).rows,
  );
  const labels = new Map<string, { name: string; type: TenantType }>();
  for (const row of rows) {
    const type = TenantTypeSchema.safeParse(row.type);
    if (type.success) labels.set(row.id, { name: row.name, type: type.data });
  }
  return labels;
}

/** Builds the caller's own /v1/me payload from their loaded access and self-scope codes. */
export async function describeMe(
  db: Database,
  access: CallerAccess,
  selfPermissions: readonly string[],
): Promise<MeResponse> {
  const scopedRoles = [
    ...new Set(
      access.grants.filter((grant) => grant.scopeObjectId !== null).map((grant) => grant.role.code),
    ),
  ];
  const types = await objectTypes(db, access.personId, scopedRoles);

  // One entry per place: the tenant (or its subtree) or one object of it.
  const entries = new Map<string, { access: Place; codes: Set<string> }>();
  for (const grant of access.grants) {
    let place: Place;
    if (grant.scopeObjectId !== null) {
      const type = types.get(grant.role.code);
      // An object scope whose type the catalog does not name is left out
      // (fail closed: the UI shows less, every route still checks).
      if (type === undefined) continue;
      place = {
        tenantId: grant.tenantId,
        appliesTo: 'object',
        object: { type, id: grant.scopeObjectId },
      };
    } else {
      // A break-glass grant never reaches below its own tenant (02 D3, B1).
      const subtree = grant.role.inheritsDown && grant.kind !== 'break_glass';
      place = { tenantId: grant.tenantId, appliesTo: subtree ? 'subtree' : 'tenant', object: null };
    }
    const key = `${place.tenantId}|${place.appliesTo}|${place.object?.type ?? ''}|${place.object?.id ?? ''}`;
    const entry = entries.get(key) ?? { access: place, codes: new Set<string>() };
    for (const code of grant.role.permissions) entry.codes.add(code);
    entries.set(key, entry);
  }

  const labels = await tenantLabels(db, access, [
    ...new Set([...entries.values()].map((entry) => entry.access.tenantId)),
  ]);

  return {
    personId: access.personId,
    displayName: null,
    memberships: access.memberships.map((membership) => ({
      membershipId: membership.membershipId,
      tenantId: membership.tenantId,
      kind: membership.kind as MeResponse['memberships'][number]['kind'],
      validTo: membership.validTo?.toISOString() ?? null,
    })),
    access: [...entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, entry]) => {
        const label = labels.get(entry.access.tenantId);
        // A tenant the scoped read cannot name is left out (fail closed: the
        // UI shows less, every route still checks). Cannot happen while a
        // grant's tenant is in the caller's scope.
        if (label === undefined) return [];
        return [
          {
            ...entry.access,
            tenantName: label.name,
            tenantType: label.type,
            permissions: [...entry.codes].sort(),
          },
        ];
      }),
    selfPermissions: [...new Set(selfPermissions)].sort(),
  };
}
