import type { MeAccess, MeResponse } from '@ivu/contracts';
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

/** Builds the caller's own /v1/me payload from their loaded access. */
export async function describeMe(db: Database, access: CallerAccess): Promise<MeResponse> {
  const scopedRoles = [
    ...new Set(
      access.grants.filter((grant) => grant.scopeObjectId !== null).map((grant) => grant.role.code),
    ),
  ];
  const types = await objectTypes(db, access.personId, scopedRoles);

  // One entry per place: the tenant (or its subtree) or one object of it.
  const entries = new Map<string, { access: Omit<MeAccess, 'permissions'>; codes: Set<string> }>();
  for (const grant of access.grants) {
    let place: Omit<MeAccess, 'permissions'>;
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
      .map(([, entry]) => ({ ...entry.access, permissions: [...entry.codes].sort() })),
  };
}
