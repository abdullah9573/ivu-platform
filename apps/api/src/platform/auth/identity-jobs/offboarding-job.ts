import type { IdentityProviderAdmin } from '../keycloak-identity-admin.js';
import type { OffboardingJobRequest } from './identity-job-scheduler.js';
import type { IdentityJobStore, ProviderIdentity } from './identity-job-store.js';

// The offboarding job (SEC-01, OPS-05; 03-data-model 4.2; threat model
// IDN-4, TOP-5; decision log 2026-12-17; Milestone 0 task 12):
//
//   1. in the database (core.offboard_person), as the administrator who
//      asked, whose `core.person.offboard` grants are checked now (review
//      S2): end every live membership, lock the accounts and move the token
//      cut-off, so the API refuses the person's tokens on their next request;
//   2. at Keycloak: disable the user (review N3) and end all their sessions,
//      so neither a new sign-in nor a refresh token works.
//
// Step 1 runs once: its result (the Keycloak identities, IDs only) is the
// checkpoint a retry passes back, because after step 1 the person no longer
// has memberships the administrator could act on. Only identities of the
// configured realm issuer are touched (review N4). The adapter's client
// secret is read only by the identity job runner (parseIdentityJobConfig),
// never by the API.
//
// TODO(M0-14): the worker runs this from a queued job and stores the
// checkpoint in the job data between attempts.
// TODO(M0-14): the job carries a request id written by an app_api function
// that checked the real caller; the actor is read from that row, never from
// the queue payload (R2-S3).

/** Input of one run. */
export interface OffboardingJobInput extends OffboardingJobRequest {
  /** From a failed earlier attempt: step 1 is done, only step 2 is left. */
  readonly checkpoint?: readonly ProviderIdentity[];
}

/** Thrown when Keycloak fails after the database step; retry with the checkpoint. */
export class OffboardingIncompleteError extends Error {
  override readonly name = 'OffboardingIncompleteError';

  constructor(
    readonly checkpoint: readonly ProviderIdentity[],
    options: { cause: unknown },
  ) {
    super('Offboarding ended the access in the database; ending Keycloak access failed', options);
  }
}

/** Ends a person's access everywhere. */
export class OffboardingJob {
  /** @param issuer The configured realm issuer (review N4). */
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: IdentityProviderAdmin,
    private readonly issuer: string,
  ) {}

  async run(input: OffboardingJobInput): Promise<{ readonly sessionsEnded: number }> {
    const identities =
      input.checkpoint ??
      (await this.store.offboard(input.actorPersonId, input.personId, input.reasonCode));
    const own = identities.filter((identity) => identity.issuer === this.issuer);
    try {
      for (const identity of own) {
        await this.provider.disableUser(identity.subject);
        await this.provider.endAllSessions(identity.subject);
      }
    } catch (error) {
      throw new OffboardingIncompleteError(identities, { cause: error });
    }
    return { sessionsEnded: own.length };
  }
}
