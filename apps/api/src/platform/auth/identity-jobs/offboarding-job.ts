import type { IdentityProviderAdmin } from '../keycloak-identity-admin.js';
import type { OffboardingJobRequest } from './identity-job-inputs.js';
import type { IdentityJobStore, ProviderIdentity } from './identity-job-store.js';

// The offboarding job (SEC-01, OPS-05; 03-data-model 4.2; threat model
// IDN-4, TOP-5; decision log 2026-12-17 and 2026-12-19; Milestone 0 tasks
// 12 and 14). It runs from the `core.offboarding.requested` outbox event and
// carries only the request id; the request row, written by
// core.request_offboarding() in the asking administrator's own transaction
// after their permission was checked, is the authority (review R2-S3):
//
//   1. in the database, in one transaction whose context person is the
//      request's actor (read from the row, never from the queue): consume
//      the request, then core.offboard_person() checks the actor's
//      `core.person.offboard` grants again now (review S2), ends every live
//      membership, locks the accounts and moves the token cut-off, so the API
//      refuses the person's tokens on their next request;
//   2. at Keycloak: disable the user (review N3) and end all their sessions,
//      so neither a new sign-in nor a refresh token works.
//
// Step 1 runs once: the request is consumed in the same transaction. A
// retry after a Keycloak failure finds it consumed and reads the person's
// identities again (core.offboarding_request_identities), so only step 2
// repeats. A database refusal (the actor lost the permission, the person is
// a learner or works elsewhere) rolls everything back and is not retried.
// Only identities of the configured realm issuer are touched (review N4).
// The adapter's client secret is read only by the worker's identity jobs
// (parseIdentityJobConfig), never by the API.

/** Thrown when the request id names no request; the job is not retried. */
export class OffboardingRequestMissingError extends Error {
  override readonly name = 'OffboardingRequestMissingError';
}

/** PostgreSQL refusal classes of the offboarding functions (permission, invalid request). */
const REFUSALS = new Set(['42501', '22023']);

/** True for a refusal by the database, drizzle-wrapped or not. */
export function isDatabaseRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && REFUSALS.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** True when the database refused because the person was rehired (R3-N2). */
export function isRehireRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.message.includes('core.offboarding_rehired')) return true;
    current = current.cause;
  }
  return false;
}

/** Thrown by finishKeycloakStep() for a request whose database step has not run. */
export class OffboardingRequestPendingError extends Error {
  override readonly name = 'OffboardingRequestPendingError';
}

/** Thrown when Keycloak fails after the database step; the job is retried (step 2 only). */
export class OffboardingIncompleteError extends Error {
  override readonly name = 'OffboardingIncompleteError';

  constructor(options: { cause: unknown }) {
    super('Offboarding ended the access in the database; ending Keycloak access failed', options);
  }
}

/** Ends a person's access everywhere, as their offboarding request says. */
export class OffboardingJob {
  /** @param issuer The configured realm issuer (review N4). */
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: IdentityProviderAdmin,
    private readonly issuer: string,
  ) {}

  /** The person the request names, for the per-person job lock; undefined for no request. */
  async personOf(input: OffboardingJobRequest): Promise<string | undefined> {
    return (await this.store.offboardingRequest(input.requestId))?.personId;
  }

  /** The request's state, for choosing the alert of a job that used up its retries (R3-S1). */
  async statusOf(input: OffboardingJobRequest): Promise<'pending' | 'consumed' | undefined> {
    return (await this.store.offboardingRequest(input.requestId))?.status;
  }

  /**
   * Repeats only the Keycloak step of a request whose database step has
   * run (status consumed), for the owner after the job used up its retries
   * (alert `identity-offboarding-incomplete`, runbook
   * docs/runbooks/identity-jobs.md; task 14 review S1). A pending request
   * is refused: its database step belongs to the job, as its actor. Only
   * accounts still locked are touched, and a rehired person is refused by
   * the database (R2-S1). Writes one audit event, success or failure
   * (R2-S3). The caller holds the person's IdentityJobLock (R2-N4).
   */
  async finishKeycloakStep(requestId: string): Promise<{ readonly sessionsEnded: number }> {
    const request = await this.store.offboardingRequest(requestId);
    if (request === undefined) {
      throw new OffboardingRequestMissingError('no offboarding request with this id');
    }
    if (request.status !== 'consumed') {
      throw new OffboardingRequestPendingError(
        'the request has not run its database step; the worker job runs it',
      );
    }
    let succeeded = false;
    try {
      const result = await this.endProviderAccess(await this.store.offboardedIdentities(requestId));
      succeeded = true;
      return result;
    } finally {
      // The evidence of the owner's command, success or failure (R2-S3).
      await this.store.recordOffboardingFinished(requestId, succeeded);
    }
  }

  async run(input: OffboardingJobRequest): Promise<{ readonly sessionsEnded: number }> {
    const request = await this.store.offboardingRequest(input.requestId);
    if (request === undefined) {
      throw new OffboardingRequestMissingError('no offboarding request with this id');
    }
    if (request.status === 'pending') {
      return this.endProviderAccess(
        await this.store.runOffboardingRequest(input.requestId, request.actorPersonId),
      );
    }
    // The database step has run: any failure from here on leaves the
    // offboarding incomplete, never pending, except a refusal by the
    // database (a rehire, a permission), which is passed on as it is
    // (review R3-S1).
    let identities: readonly ProviderIdentity[];
    try {
      identities = await this.store.offboardedIdentities(input.requestId);
    } catch (error) {
      if (isDatabaseRefusal(error)) throw error;
      throw new OffboardingIncompleteError({ cause: error });
    }
    return this.endProviderAccess(identities);
  }

  private async endProviderAccess(
    identities: readonly ProviderIdentity[],
  ): Promise<{ readonly sessionsEnded: number }> {
    const own = identities.filter((identity) => identity.issuer === this.issuer);
    try {
      for (const identity of own) {
        await this.provider.disableUser(identity.subject);
        await this.provider.endAllSessions(identity.subject);
      }
    } catch (error) {
      throw new OffboardingIncompleteError({ cause: error });
    }
    return { sessionsEnded: own.length };
  }
}
