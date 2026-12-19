import { createHash } from 'node:crypto';
import type { WriteAuthorizationModelRequest } from '@openfga/sdk';
import reviewedModel from './authorization-model.json' with { type: 'json' };

// The reviewed OpenFGA model (Milestone 0 task 13; threat model FGA-2).
// authorization-model.fga is the source people read and review;
// authorization-model.json is its compiled form, kept as a file snapshot by
// model.spec.ts (the model-diff test): a change to the .fga file without the
// reviewed JSON, or the other way round, fails CI. The API and the deploy
// command use only this JSON, and the API refuses to start when the model
// pinned by OPENFGA_AUTHORIZATION_MODEL_ID differs from it.

/** The compiled, reviewed model, ready for WriteAuthorizationModel. */
export const AUTHORIZATION_MODEL: WriteAuthorizationModelRequest =
  reviewedModel as unknown as WriteAuthorizationModelRequest;

/** Object types of the model (authorization-model.fga). */
export const FGA_TYPES = {
  person: 'person',
  grant: 'grant',
  breakGlassGrant: 'break_glass_grant',
  tenant: 'tenant',
} as const;

/** Object types a role can be scoped to (core.roles.object_scope_type, D16). */
export const OBJECT_SCOPE_TYPES = [
  'course_offering',
  'section',
  'assessment_delivery',
  'exam_sitting',
] as const;

/** One of the object-scope types. */
export type ObjectScopeType = (typeof OBJECT_SCOPE_TYPES)[number];

/** Types the policy guard may check a permission on. */
export type CheckObjectType = typeof FGA_TYPES.tenant | ObjectScopeType;

/** Relations of the model. */
export const FGA_RELATIONS = {
  holder: 'holder',
  parent: 'parent',
  actsHere: 'acts_here',
  actsDown: 'acts_down',
  actsOnObject: 'acts_on_object',
  objectTenant: 'tenant',
  /** The one relation every permission check asks for. */
  acts: 'acts',
} as const;

/** Conditions of the model and the parameters each tuple persists. */
export const FGA_CONDITIONS = {
  rolePermits: 'role_permits',
  grantActive: 'grant_active',
  breakGlassActive: 'break_glass_active',
} as const;

/**
 * The end used for a grant without `valid_to`: OpenFGA timestamps have no
 * "open end", and the year 9999 is the largest RFC 3339 year.
 */
export const OPEN_END = '9999-12-31T00:00:00Z';

/**
 * Drops null values, empty strings, empty arrays and empty objects, so the
 * model compiled from the DSL and the model OpenFGA returns (which fills in
 * `metadata: null`, `module: ""` and `generic_types: []`) compare equal when
 * they mean the same.
 */
export function normalizeModel(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(normalizeModel).filter((item) => item !== undefined);
    return items.length === 0 ? undefined : items;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, normalizeModel(item)] as const)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
  }
  return value === null || value === '' ? undefined : value;
}

/**
 * SHA-256 (hex) over the normalized schema version, type definitions and
 * conditions, with keys in sorted order. Two models with the same digest
 * authorize the same way.
 */
export function modelDigest(model: {
  readonly schema_version?: string;
  readonly type_definitions?: unknown;
  readonly conditions?: unknown;
}): string {
  const normalized = normalizeModel({
    schema_version: model.schema_version,
    type_definitions: model.type_definitions,
    conditions: model.conditions,
  });
  return createHash('sha256')
    .update(JSON.stringify(normalized ?? null))
    .digest('hex');
}

/** Digest of the reviewed model. */
export const AUTHORIZATION_MODEL_DIGEST = modelDigest(AUTHORIZATION_MODEL);
