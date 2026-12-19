import * as z from 'zod';

// GET /v1/me (Milestone 0 task 14; decision log 2026-12-18, standing
// authority; CONTRIBUTING.md section 4). What the web app shows or hides is
// driven by this payload: the signed-in person's own ID, their active
// memberships and, per tenant, the permission codes and object scopes of
// their current grants, all loaded on the server (never from token claims).
// It is a display aid only: every route still checks its own permission.
// No decrypted personal data: names and emails stay in the encrypted
// personal-data record.

/** A staff membership of the caller that is active now. */
export const MeMembershipSchema = z.strictObject({
  membershipId: z.uuid(),
  tenantId: z.uuid(),
  kind: z.enum(['staff', 'contractor', 'owner']),
  /** When the membership ends, if it is fixed-term (ISO 8601, UTC). */
  validTo: z.iso.datetime().nullable(),
});

/**
 * Permissions the caller holds in one place: on the tenant only, on the
 * tenant and its whole subtree (a role that inherits down), or on one
 * object of the tenant (an object-scoped role).
 */
export const MeAccessSchema = z.strictObject({
  tenantId: z.uuid(),
  appliesTo: z.enum(['tenant', 'subtree', 'object']),
  /** Set only when `appliesTo` is `object`. */
  object: z
    .strictObject({
      type: z.enum(['course_offering', 'section', 'assessment_delivery', 'exam_sitting']),
      id: z.uuid(),
    })
    .nullable(),
  /** Permission codes, sorted, for example `core.tenant.read`. */
  permissions: z.array(z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/)),
});

/** The response of GET /v1/me. */
export const MeResponseSchema = z.strictObject({
  personId: z.uuid(),
  /**
   * A name to greet the person with. Always null in Milestone 0: the only
   * names are in the encrypted personal-data record, which /v1/me never
   * decrypts (open question in the task 14 pull request).
   */
  displayName: z.string().max(200).nullable(),
  memberships: z.array(MeMembershipSchema),
  access: z.array(MeAccessSchema),
});

/** The response of GET /v1/me. */
export type MeResponse = z.infer<typeof MeResponseSchema>;
/** One active membership in GET /v1/me. */
export type MeMembership = z.infer<typeof MeMembershipSchema>;
/** One permission entry in GET /v1/me. */
export type MeAccess = z.infer<typeof MeAccessSchema>;
