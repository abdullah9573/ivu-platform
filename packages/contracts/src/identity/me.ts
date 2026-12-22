import * as z from 'zod';
import { TenantTypeSchema } from '../tenancy/tenants.js';

// GET /v1/me (Milestone 0 task 14; decision log 2026-12-18, standing
// authority; CONTRIBUTING.md section 4). What the web app shows or hides is
// driven by this payload: the signed-in person's own ID, their active
// memberships and, per tenant, the permission codes and object scopes of
// their current grants, all loaded on the server (never from token claims).
// It is a display aid only: every route still checks its own permission.
// The only personal data is `displayName`, the caller's own name, decrypted
// for them alone (Q-11); emails and every other value stay in the encrypted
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
  /**
   * The tenant's name, so a person without `core.tenant.read` still sees
   * which organisation a menu belongs to (Milestone 1 task 37b (a)). An
   * organisation name, never personal data.
   */
  tenantName: z.string().min(1).max(200),
  /** The tenant's type, which places it in a portal (task 37b (a)). */
  tenantType: TenantTypeSchema,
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
   * A name to greet the person with: their own preferred name, or else their
   * given name, decrypted for the signed-in person only (owner decision
   * 2026-12-19, Q-11; Milestone 1 task 2). Privacy class `pii`; never stored
   * anywhere else. Null when the person has no name on record or the
   * personal-data key store cannot answer.
   */
  displayName: z.string().max(200).nullable(),
  memberships: z.array(MeMembershipSchema),
  access: z.array(MeAccessSchema),
  /**
   * The permission codes of the self-scope roles that apply to the caller
   * now (Milestone 1 task 37b (c); data model 4.4: students and applicants
   * act through self scope, never a tenant membership): the `applicant`
   * role's codes when the person signed in through the applicant client.
   * Sorted. They name the caller's own records only and carry no tenant;
   * every route still checks its own rule.
   */
  selfPermissions: z.array(z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/)),
});

/** The response of GET /v1/me. */
export type MeResponse = z.infer<typeof MeResponseSchema>;
/** One active membership in GET /v1/me. */
export type MeMembership = z.infer<typeof MeMembershipSchema>;
/** One permission entry in GET /v1/me. */
export type MeAccess = z.infer<typeof MeAccessSchema>;
