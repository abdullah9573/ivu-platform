// What an identity job is given (Milestone 0 tasks 12 and 14; decision log
// 2026-12-19, task 12 review rows S2, D3, R2-S3). Jobs carry IDs only, never
// a tenant scope or a person context (threat model OBX-6), and the queue
// payload is never the authority:
//
// - the MFA enrolment job and the login-policy sync are queued by the
//   worker's event consumer from the `core.role_grant.approved` and
//   `core.role_grant.revoked` outbox events, once per event id; they name
//   the grant, and the database acts only on what the grant row says when
//   the job runs (core.grant_job_target, core.grant_needs_enrolment);
// - the staff provisioning job (Milestone 1 task 3) is queued from the
//   `core.membership.created` event and names the membership; the sign-out
//   job is queued from `core.account.tokens_revoked` and names the account;
// - the offboarding job is queued from the `core.offboarding.requested`
//   event and names the request row that core.request_offboarding() wrote
//   in the asking administrator's own transaction after checking their
//   permission; the actor is read from that row (identity-job-store.ts).
//
// Identity jobs of one person run one at a time (IdentityJobLock, advisory
// lock key 7), so the login-policy sync never acts on a level that a
// concurrent job is changing (R2-N3).

/** A job about one role grant. */
export interface GrantJobRequest {
  readonly tenantId: string;
  readonly grantId: string;
}

/** An offboarding job: the request row written by core.request_offboarding(). */
export interface OffboardingJobRequest {
  readonly requestId: string;
}

/**
 * A staff provisioning job (Milestone 1 task 3): the membership named by a
 * `core.membership.created` event; the job acts only on what the membership
 * row says when it runs (core.staff_provisioning_target).
 */
export interface MembershipJobRequest {
  readonly tenantId: string;
  readonly membershipId: string;
}
