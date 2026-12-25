import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Staff administration (Milestone 1 task 3; data model 2.2, 2.19.3, 2.19.8,
// 4.3, 4.4; database design D3, D16; SEC-02, TEN-01, TEN-05, OPS-05; threat
// model API-1, API-2, API-4, IDN-3, IDN-12, TOP-5, TOP-6). Every route sits
// under the tenant it acts on, `/v1/tenants/{tenantId}/...`; the tenant is
// checked against the caller's server-side scope, so a tenant outside it
// answers 404, never 403. The database functions check the permission,
// grantability and target protection again. Request schemas are strict:
// an unknown key, including any field that would set a scope, a status or
// an actor, is refused with 400. No response carries a name or an email:
// personal data stays in the encrypted record.

const UUID = z.uuid();

/** A reason code such as `contract_ended`: no free text (threat model AUD-5). */
export const ReasonCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * A short label without control or invisible format characters (Unicode Cc
 * and Cf), except the zero-width non-joiner and joiner that Persian, Urdu
 * and Indic spellings need (as tenant names, task 14 review R2-N2).
 */
function label(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u);
}

/**
 * A person's given or family name: a label that also passes Keycloak's
 * `person-name-prohibited-characters` rule (Keycloak 26, on firstName and
 * lastName), so the worker can create the Keycloak user with it (task 3
 * security review N1). Refused: < > & " $ % ! # ? ; * ~ / \ | ^ = [ ] { } ( ) and the section sign (U+00A7).
 */
const PERSON_NAME = label(200).regex(/^[^<>&"$%!#?\u00A7;*~/\\|^=[\]{}()]+$/u);

/** Kinds of staff membership (data model 2.2). */
export const MembershipKindSchema = z.enum(['staff', 'contractor', 'owner']);

/** Path of the routes on one tenant. */
export const StaffTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of the routes on one invitation. */
export const InvitationParamsSchema = z.strictObject({ tenantId: UUID, invitationId: UUID });
/** Path of the routes on one membership. */
export const MembershipParamsSchema = z.strictObject({ tenantId: UUID, membershipId: UUID });
/** Path of the routes on one role grant. */
export const RoleGrantParamsSchema = z.strictObject({ tenantId: UUID, grantId: UUID });
/** Path of the routes on one person, seen from a tenant they work for. */
export const StaffPersonParamsSchema = z.strictObject({ tenantId: UUID, personId: UUID });

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

/**
 * Body of POST /v1/tenants/{tenantId}/invitations. The email is only hashed
 * (blind index): the invitation can be accepted only by a person whose
 * VERIFIED email matches, in their own session (IDN-12).
 */
export const CreateInvitationRequestSchema = z.strictObject({
  kind: MembershipKindSchema,
  title: label(200).optional(),
  email: z.email().max(320),
});

/** Invitation status (data model 2.2). */
export const InvitationStatusSchema = z.enum(['pending', 'accepted', 'revoked', 'expired']);

/** An invitation as staff administrators see it (no email: only its hash is stored). */
export const InvitationSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  kind: MembershipKindSchema,
  title: z.string().nullable(),
  status: InvitationStatusSchema,
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});

/**
 * The answer to POST /v1/tenants/{tenantId}/invitations. `token` is the
 * one-time invitation token, shown only in the first answer (never stored,
 * only its hash is): an idempotent replay answers `token: null`; revoke the
 * invitation and invite again if it was lost. Until invitation emails exist
 * (task 7) the administrator passes it to the invitee, who accepts it with
 * a POST (task 2), never in a URL.
 */
export const CreatedInvitationSchema = InvitationSchema.extend({
  // TODO(M2-3): send the invitation by email from the notification job and
  // stop answering the token here (decision log 2026-12-20, Q3).
  token: z
    .string()
    .regex(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/)
    .nullable(),
});

// ---------------------------------------------------------------------------
// Staff persons and memberships
// ---------------------------------------------------------------------------

/**
 * Body of POST /v1/tenants/{tenantId}/staff: a brand-new person and their
 * membership in one step (no existing person can be attached). The email is
 * typed by an administrator, so it stays unverified and can never accept an
 * invitation; the worker creates the person's Keycloak user for exactly this
 * person and emails them the account setup link (decision log 2026-12-19).
 */
export const CreateStaffRequestSchema = z.strictObject({
  kind: MembershipKindSchema,
  title: label(200).optional(),
  givenName: PERSON_NAME,
  familyName: PERSON_NAME,
  email: z.email().max(320),
  /** E.164, for example `+10000000000`. */
  phone: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .optional(),
  /** End of a fixed-term membership (ISO 8601, UTC). */
  validTo: z.iso.datetime().optional(),
});

/** Membership status (data model 2.2). */
export const MembershipStatusSchema = z.enum(['active', 'suspended', 'ended']);

/** A staff membership. */
export const MembershipSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  personId: UUID,
  kind: MembershipKindSchema,
  title: z.string().nullable(),
  /** How it began: an accepted invitation, an administrator-created person, or the bootstrap runbook. */
  origin: z.enum(['invitation', 'new_person', 'seed']),
  status: MembershipStatusSchema,
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime().nullable(),
  endedReason: ReasonCodeSchema.nullable(),
  /**
   * The person's display name, decrypted on the server (Milestone 2 task 4)
   * on the reads and the create-staff answer: only for a caller holding
   * `core.membership.manage` through a grant on this tenant itself, and only
   * while the person has a current link to it; otherwise null. Never an
   * email.
   */
  displayName: z.string().nullable(),
});

/** Query of GET /v1/tenants/{tenantId}/memberships (keyset pages). */
export const ListMembershipsQuerySchema = PageQuerySchema.extend({
  status: MembershipStatusSchema.optional(),
});

/** A page of memberships. */
export const MembershipPageSchema = pageSchema(MembershipSchema);

/**
 * The answer to POST /v1/tenants/{tenantId}/memberships/{membershipId}/setup-link:
 * the worker sends the account setup link again, but only while the
 * person's Keycloak user has no password yet (an administrator-created
 * membership only; task 3 review D4).
 */
export const SetupLinkRequestSchema = z.strictObject({
  membershipId: UUID,
  personId: UUID,
});

/** Body of POST /v1/tenants/{tenantId}/memberships/{membershipId}/end. */
export const EndMembershipRequestSchema = z.strictObject({ reasonCode: ReasonCodeSchema });

// ---------------------------------------------------------------------------
// Role grants
// ---------------------------------------------------------------------------

/** Role codes of the catalog, for example `franchise_admin`. */
export const RoleCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * Body of POST /v1/tenants/{tenantId}/role-grants. The requester must be
 * allowed to grant the role on this tenant (grantability, data model 4.4)
 * and the role must fit the tenant type: a franchise administrator cannot
 * ask for an HQ role. Object-scoped grants are not offered yet: they wait
 * for the object-to-tenant tuples (Milestone 1 rule "object scopes need
 * their tuples first", task 22). A break-glass grant needs a purpose, an
 * end at most 24 hours later and two different approvers (TEN-05).
 */
export const RequestRoleGrantRequestSchema = z.strictObject({
  membershipId: UUID,
  roleCode: RoleCodeSchema,
  kind: z.enum(['standard', 'break_glass']).optional(),
  purpose: label(500).optional(),
  reason: label(500).optional(),
  validFrom: z.iso.datetime().optional(),
  validTo: z.iso.datetime().optional(),
});

/** Role grant status (data model 2.2). */
export const RoleGrantStatusSchema = z.enum(['requested', 'approved', 'rejected', 'revoked']);

/** A role grant. */
export const RoleGrantSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  membershipId: UUID,
  roleCode: RoleCodeSchema,
  kind: z.enum(['standard', 'delegation', 'break_glass']),
  status: RoleGrantStatusSchema,
  purpose: z.string().nullable(),
  reason: z.string().nullable(),
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime().nullable(),
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  approvedBy: UUID.nullable(),
  approvedAt: z.iso.datetime().nullable(),
  secondApproverId: UUID.nullable(),
  revokedAt: z.iso.datetime().nullable(),
  revokeReason: ReasonCodeSchema.nullable(),
});

/** Query of GET /v1/tenants/{tenantId}/role-grants (keyset pages). */
export const ListRoleGrantsQuerySchema = PageQuerySchema.extend({
  status: RoleGrantStatusSchema.optional(),
  membershipId: UUID.optional(),
});

/** A page of role grants. */
export const RoleGrantPageSchema = pageSchema(RoleGrantSchema);

/** Body of POST /v1/tenants/{tenantId}/role-grants/{grantId}/revoke. */
export const RevokeRoleGrantRequestSchema = z.strictObject({ reasonCode: ReasonCodeSchema });

// ---------------------------------------------------------------------------
// Offboarding and sign-out
// ---------------------------------------------------------------------------

/** Body of POST /v1/tenants/{tenantId}/persons/{personId}/offboarding. */
export const OffboardingRequestBodySchema = z.strictObject({ reasonCode: ReasonCodeSchema });

/**
 * An offboarding request (OPS-05). The worker runs it as the administrator
 * who asked: it ends every live membership, locks the accounts, refuses the
 * person's tokens and ends their Keycloak sessions. The same administrator
 * asking again for the same person gets the same request id.
 */
export const OffboardingRequestSchema = z.strictObject({
  id: UUID,
  personId: UUID,
});

/**
 * The answer to POST /v1/tenants/{tenantId}/persons/{personId}/sign-out:
 * every token of the person issued before the request is refused at once,
 * and the worker ends their Keycloak sessions so no refresh works (IDN-4).
 */
export const SignOutSchema = z.strictObject({
  personId: UUID,
});

/** Body of POST /v1/tenants/{tenantId}/invitations. */
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequestSchema>;
/** An invitation. */
export type Invitation = z.infer<typeof InvitationSchema>;
/** A created invitation with its one-time token. */
export type CreatedInvitation = z.infer<typeof CreatedInvitationSchema>;
/** Body of POST /v1/tenants/{tenantId}/staff. */
export type CreateStaffRequest = z.infer<typeof CreateStaffRequestSchema>;
/** A staff membership. */
export type Membership = z.infer<typeof MembershipSchema>;
/** A page of memberships. */
export type MembershipPage = z.infer<typeof MembershipPageSchema>;
/** Query of GET /v1/tenants/{tenantId}/memberships. */
export type ListMembershipsQuery = z.infer<typeof ListMembershipsQuerySchema>;
/** Body of POST /v1/tenants/{tenantId}/role-grants. */
export type RequestRoleGrantRequest = z.infer<typeof RequestRoleGrantRequestSchema>;
/** A role grant. */
export type RoleGrant = z.infer<typeof RoleGrantSchema>;
/** A page of role grants. */
export type RoleGrantPage = z.infer<typeof RoleGrantPageSchema>;
/** Query of GET /v1/tenants/{tenantId}/role-grants. */
export type ListRoleGrantsQuery = z.infer<typeof ListRoleGrantsQuerySchema>;
/** An offboarding request. */
export type OffboardingRequest = z.infer<typeof OffboardingRequestSchema>;
/** A sign-out. */
export type SignOut = z.infer<typeof SignOutSchema>;
/** A setup-link request. */
export type SetupLinkRequest = z.infer<typeof SetupLinkRequestSchema>;
