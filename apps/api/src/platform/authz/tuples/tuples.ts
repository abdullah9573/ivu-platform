import {
  FGA_CONDITIONS,
  FGA_RELATIONS,
  FGA_TYPES,
  OBJECT_SCOPE_TYPES,
  OPEN_END,
  type ObjectScopeType,
} from '../model/authorization-model.js';

// Tuple generation (Milestone 0 task 13; database design D16; threat model
// FGA-1, FGA-2). OpenFGA is a projection of core: every tuple the store may
// hold is computed here from database facts, and nothing else writes tuples.
// The same function feeds the event-driven sync and the hourly drift check,
// so both always agree on what "correct" means.

/** One grant that gives access, as core.authz_grant_facts() returns it. */
export interface GrantFact {
  readonly grantId: string;
  readonly personId: string;
  readonly tenantId: string;
  readonly kind: 'standard' | 'delegation' | 'break_glass';
  /** core.roles.inherits_down of the granted role. */
  readonly inheritsDown: boolean;
  readonly scopeObjectType: string | null;
  readonly scopeObjectId: string | null;
  /** The later of the grant's and the membership's start. */
  readonly validFrom: Date;
  /** The earlier of the grant's and the membership's end; null when open. */
  readonly validUntil: Date | null;
  /** The role's permission codes (core.role_permissions). */
  readonly permissions: readonly string[];
}

/** One edge of the current tenant tree (core.tenant_closure, depth 1). */
export interface TenantEdge {
  readonly parentId: string;
  readonly childId: string;
}

/** A relationship tuple with its optional condition. */
export interface FgaTuple {
  readonly user: string;
  readonly relation: string;
  readonly object: string;
  readonly condition?: {
    readonly name: string;
    readonly context: Readonly<Record<string, unknown>>;
  };
}

/** Why a fact produced no tuple; reported by the sync, never silently dropped. */
export type SkippedFactReason =
  | 'break_glass_without_end'
  | 'break_glass_with_object_scope'
  | 'unknown_object_scope_type'
  | 'invalid_identifier';

/** A fact the generator refused, with the reason. */
export interface SkippedFact {
  readonly grantId: string;
  readonly reason: SkippedFactReason;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PERMISSION = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

function isObjectScopeType(value: string): value is ObjectScopeType {
  return (OBJECT_SCOPE_TYPES as readonly string[]).includes(value);
}

/** The tuples of one grant: the holder tuple and, when the role has permissions, its binding. */
export function tuplesForGrant(
  fact: GrantFact,
): { readonly tuples: readonly FgaTuple[] } | { readonly skipped: SkippedFactReason } {
  const ids = [fact.grantId, fact.personId, fact.tenantId, fact.scopeObjectId ?? fact.grantId];
  if (!ids.every((id) => UUID.test(id)) || !fact.permissions.every((p) => PERMISSION.test(p))) {
    return { skipped: 'invalid_identifier' };
  }
  const breakGlass = fact.kind === 'break_glass';
  // 02 D3 rule 3, TEN-05: a break-glass grant has an end and covers only
  // its own tenant. The database enforces both; the generator refuses too.
  if (breakGlass && fact.validUntil === null) return { skipped: 'break_glass_without_end' };
  if (breakGlass && fact.scopeObjectId !== null)
    return { skipped: 'break_glass_with_object_scope' };
  if (fact.scopeObjectId !== null && !isObjectScopeType(fact.scopeObjectType ?? '')) {
    return { skipped: 'unknown_object_scope_type' };
  }

  const grantType = breakGlass ? FGA_TYPES.breakGlassGrant : FGA_TYPES.grant;
  const grantObject = `${grantType}:${fact.grantId}`;
  const tuples: FgaTuple[] = [
    {
      user: `${FGA_TYPES.person}:${fact.personId}`,
      relation: FGA_RELATIONS.holder,
      object: grantObject,
      condition: {
        name: breakGlass ? FGA_CONDITIONS.breakGlassActive : FGA_CONDITIONS.grantActive,
        // Persisted parameters only (FGA-4); the server adds current_time
        // and live_grant_ids on each query.
        context: {
          grant_id: fact.grantId,
          valid_from: fact.validFrom.toISOString(),
          valid_until: fact.validUntil?.toISOString() ?? OPEN_END,
        },
      },
    },
  ];
  if (fact.permissions.length > 0) {
    const bound =
      fact.scopeObjectId !== null
        ? {
            relation: FGA_RELATIONS.actsOnObject,
            object: `${fact.scopeObjectType}:${fact.scopeObjectId}`,
          }
        : {
            relation:
              fact.inheritsDown && !breakGlass ? FGA_RELATIONS.actsDown : FGA_RELATIONS.actsHere,
            object: `${FGA_TYPES.tenant}:${fact.tenantId}`,
          };
    tuples.push({
      user: `${grantObject}#${FGA_RELATIONS.holder}`,
      ...bound,
      condition: {
        name: FGA_CONDITIONS.rolePermits,
        context: { role_permissions: [...new Set(fact.permissions)].sort() },
      },
    });
  }
  return { tuples };
}

/** The parent tuples of the tenant tree. */
export function tuplesForEdges(edges: readonly TenantEdge[]): FgaTuple[] {
  return edges
    .filter((edge) => UUID.test(edge.parentId) && UUID.test(edge.childId))
    .map((edge) => ({
      user: `${FGA_TYPES.tenant}:${edge.parentId}`,
      relation: FGA_RELATIONS.parent,
      object: `${FGA_TYPES.tenant}:${edge.childId}`,
    }));
}

/** Every tuple the store must hold for these facts, and the facts refused. */
export function expectedTuples(
  facts: readonly GrantFact[],
  edges: readonly TenantEdge[],
): {
  readonly tuples: FgaTuple[];
  readonly skipped: SkippedFact[];
  /** Break-glass grants on inheriting roles, bound to their own tenant only (logged, D3). */
  readonly narrowed: string[];
} {
  const tuples: FgaTuple[] = tuplesForEdges(edges);
  const skipped: SkippedFact[] = [];
  const narrowed: string[] = [];
  for (const fact of facts) {
    const result = tuplesForGrant(fact);
    if ('skipped' in result) {
      skipped.push({ grantId: fact.grantId, reason: result.skipped });
      continue;
    }
    tuples.push(...result.tuples);
    if (fact.kind === 'break_glass' && fact.inheritsDown) narrowed.push(fact.grantId);
  }
  return { tuples, skipped, narrowed };
}

/**
 * The tuple types the sync generates: the tree, the grant holders and the
 * grant bindings. The drift check deletes every other tuple it finds, as
 * written outside the sync path (FGA-1), and alerts on each (task 13
 * review P2, lead decision).
 */
const OWNED_TUPLES: readonly { readonly type: string; readonly relation: string }[] = [
  { type: FGA_TYPES.tenant, relation: FGA_RELATIONS.parent },
  { type: FGA_TYPES.tenant, relation: FGA_RELATIONS.actsHere },
  { type: FGA_TYPES.tenant, relation: FGA_RELATIONS.actsDown },
  { type: FGA_TYPES.grant, relation: FGA_RELATIONS.holder },
  { type: FGA_TYPES.breakGlassGrant, relation: FGA_RELATIONS.holder },
  ...OBJECT_SCOPE_TYPES.map((type) => ({ type, relation: FGA_RELATIONS.actsOnObject })),
];

/**
 * Tuple types a module will own (for example `section#tenant`). Empty in
 * Milestone 0: when a module owns object-to-tenant tuples, they are still
 * generated by platform/authz/tuples from the module's facts and checked
 * against core (the object's tenant), and only then listed here, through a
 * reviewed change.
 */
export const MODULE_OWNED_TUPLE_TYPES: readonly {
  readonly type: string;
  readonly relation: string;
}[] = [];

function typeOf(tuple: FgaTuple): string {
  return tuple.object.slice(0, tuple.object.indexOf(':'));
}

/** True for a tuple of a type and relation the sync generates. */
export function isOwnedTuple(tuple: FgaTuple): boolean {
  const type = typeOf(tuple);
  return OWNED_TUPLES.some((owned) => owned.type === type && owned.relation === tuple.relation);
}

/** True for a tuple of a type a module owns (none in Milestone 0). */
export function isModuleOwnedTuple(tuple: FgaTuple): boolean {
  const type = typeOf(tuple);
  return MODULE_OWNED_TUPLE_TYPES.some(
    (owned) => owned.type === type && owned.relation === tuple.relation,
  );
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The identity of a tuple in the store: user, relation and object. */
export function tupleKey(tuple: FgaTuple): string {
  return `${tuple.object}#${tuple.relation}@${tuple.user}`;
}

/** The full content of a tuple, condition included, for comparison. */
export function tupleContent(tuple: FgaTuple): string {
  return `${tupleKey(tuple)}|${tuple.condition === undefined ? '' : canonical(tuple.condition)}`;
}

/**
 * What to change so the store holds exactly `expected`. A tuple whose
 * condition differs is both deleted and written again: OpenFGA cannot
 * update a tuple in place.
 */
export function diffTuples(
  expected: readonly FgaTuple[],
  actual: readonly FgaTuple[],
): { readonly missing: FgaTuple[]; readonly extra: FgaTuple[] } {
  const expectedByContent = new Map(expected.map((tuple) => [tupleContent(tuple), tuple]));
  const actualByContent = new Map(actual.map((tuple) => [tupleContent(tuple), tuple]));
  return {
    missing: [...expectedByContent].filter(([c]) => !actualByContent.has(c)).map(([, t]) => t),
    extra: [...actualByContent].filter(([c]) => !expectedByContent.has(c)).map(([, t]) => t),
  };
}
