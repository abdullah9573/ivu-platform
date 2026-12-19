// Where application code hands an identity job to the worker (Milestone 0
// task 12). Jobs carry IDs only, never a tenant scope or a person context
// (threat model OBX-6; review S2, D3): the worker re-reads everything at run
// time. Grant jobs name the grant, and the database acts only on what the
// grant row says then; offboarding names the administrator who asked, and
// the database checks that person's current grants.
//
// TODO(M0-14): before these jobs are wired, the queue payload must stop being
// the authority (review round 2, R2-S3; decision log 2026-12-19): a job
// carries only an outbox or request id. An app_api definer function writes
// the request row in the same transaction where it checks
// core.has_permission() for the real caller; core.offboard_person() reads
// the actor from that row and marks it consumed; the MFA enrolment job runs
// once per `core.role_grant.approved` event id, not per grant id. Identity
// jobs of one person run one at a time (a BullMQ group or a lock keyed by
// the person), so a sync never acts on a stale read (R2-N3).
//
// TODO(M0-14): the BullMQ implementation (task 14), fed from the outbox so a job is
// never lost when the process stops between the commit and the enqueue.
// Until then only the in-memory fake in ../testing/ exists, and nothing in
// production calls the grant or offboarding paths (no endpoint before task 14).

/** A job about one role grant. */
export interface GrantJobRequest {
  readonly tenantId: string;
  readonly grantId: string;
}

/** An offboarding request. */
export interface OffboardingJobRequest {
  /** The administrator who asked; their grants are checked when the job runs. */
  readonly actorPersonId: string;
  readonly personId: string;
  /** Code such as `contract_ended` (no free text, threat model AUD-5). */
  readonly reasonCode: string;
}

/** Queues the identity jobs. */
export interface IdentityJobScheduler {
  /** A grant raised the grantee's needed sign-in level (MfaEnrolmentJob). */
  scheduleMfaEnrolment(request: GrantJobRequest): Promise<void>;
  /** A revocation lowered it: bring the login-policy roles in step (LoginPolicySyncJob). */
  scheduleLoginPolicySync(request: GrantJobRequest): Promise<void>;
  /** Offboarding (OffboardingJob). */
  scheduleOffboarding(request: OffboardingJobRequest): Promise<void>;
}

/** Injection token for the IdentityJobScheduler. */
export const IDENTITY_JOB_SCHEDULER = Symbol('IDENTITY_JOB_SCHEDULER');
