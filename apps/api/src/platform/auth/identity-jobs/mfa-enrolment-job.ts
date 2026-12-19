import type {
  EnrolmentAction,
  IdentityProviderAdmin,
  LoginPolicyRole,
} from '../keycloak-identity-admin.js';
import type { AuthenticationLevel } from '../principal.js';
import type { GrantJobRequest } from './identity-job-inputs.js';
import type { IdentityJobStore } from './identity-job-store.js';

// The MFA enrolment job (decision log 2026-12-17 "Task 12 rule", owner
// decisions 2026-12-18; threat model IDN-1, IDN-4; Milestone 0 task 12).
// Runs when a grant raised the grantee's needed sign-in level, which
// includes their first grant of a role that needs MFA. One retryable job,
// in this fixed order:
//
//   1. add the Keycloak login-policy roles, so no NEW password-only sign-in
//      can finish (the realm then demands an existing second factor);
//   2. end all their Keycloak sessions, and move the token cut-off in the
//      database, so no session started earlier (including a password
//      sign-in that raced with step 1) survives;
//   3. delete every second factor they enrolled themselves (people without
//      an MFA role may add a one-time code to their own account; owner
//      decision 2026-12-18), then end the sessions and move the cut-off
//      once more, and repeat until a listing after ending sessions finds no
//      factor: someone holding the password and a self-enrolled code could
//      sign in during step 3 and even enrol another code (review D2);
//   4. email the admin enrolment link (`execute-actions-email`, 1 hour):
//      the only way left to add a factor.
//
// The job carries the grant's ids only (review S2, D3) and runs only while
// that grant is current: the grant row, not the approver's later scope, is
// the authority. The worker queues it once per `core.role_grant.approved`
// outbox event (job id by event id, R2-S3), and it acts only when the grant
// raised the person's needed level over every current grant approved
// before it (core.grant_needs_enrolment): a second MFA role for someone
// already enrolled never deletes their factors again. Only identities of the configured realm issuer are touched
// (review N4). Every step is idempotent, so a failed run is retried from
// step 1. A retry after step 4 sends a fresh link; a factor enrolled
// through the first link in between would be deleted by step 3 and the
// person uses the new link (accepted: the job fails after step 4 only if
// Keycloak accepted the email but the response was lost).
//
// In the worker (task 14) each identity job holds the person's lock
// (IdentityJobLock, advisory key 7), so jobs of one person never overlap.

/** The link lives one hour (decision log 2026-12-17). */
export const ENROLMENT_LINK_LIFESPAN_SECONDS = 3_600;

/** Delete-and-end rounds before the job gives up and is retried. */
const MAX_CLEANUP_ROUNDS = 3;

/** Thrown when second factors keep appearing during step 3; the job is retried. */
export class MfaEnrolmentRaceError extends Error {
  override readonly name = 'MfaEnrolmentRaceError';

  constructor() {
    super('Second factors kept appearing while the enrolment job removed them');
  }
}

/**
 * Login-policy roles and enrolment action per needed level. Both roles are
 * mapped directly for phishing-resistant MFA, so removing the stronger one
 * later never leaves the person without `ivu-mfa-required` (plugin finding 1).
 */
const LEVEL_SETTINGS: Readonly<
  Record<
    Exclude<AuthenticationLevel, 'password'>,
    { roles: readonly LoginPolicyRole[]; action: EnrolmentAction }
  >
> = {
  mfa: { roles: ['ivu-mfa-required'], action: 'CONFIGURE_TOTP' },
  phishing_resistant: {
    roles: ['ivu-mfa-required', 'ivu-mfa-phishing-resistant'],
    action: 'webauthn-register',
  },
};

/** What a run did. */
export type MfaEnrolmentJobResult =
  | {
      readonly outcome: 'enrolment_sent';
      readonly level: AuthenticationLevel;
      readonly accounts: number;
    }
  | { readonly outcome: 'not_needed' }
  | { readonly outcome: 'no_active_account' };

/** Runs the four steps for every active identity of the grantee in the realm. */
export class MfaEnrolmentJob {
  /**
   * @param issuer The configured realm issuer: identities of any other
   *   issuer are left alone (review N4).
   */
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: IdentityProviderAdmin,
    private readonly issuer: string,
  ) {}

  async run(input: GrantJobRequest): Promise<MfaEnrolmentJobResult> {
    const target = await this.store.grantTarget(input.tenantId, input.grantId);
    // The grant may have been revoked, rejected or expired before the job ran.
    if (target === undefined || !target.grantCurrent || target.requiredLevel === 'password') {
      return { outcome: 'not_needed' };
    }
    // Only a grant that raised the level enrols (R2-S3): the person is
    // otherwise enrolled already, by the job of an earlier grant.
    if (!(await this.store.grantNeedsEnrolment(input.tenantId, input.grantId))) {
      return { outcome: 'not_needed' };
    }
    const subjects = target.identities
      .filter((identity) => identity.issuer === this.issuer && identity.status === 'active')
      .map((identity) => identity.subject);
    if (subjects.length === 0) return { outcome: 'no_active_account' };
    const settings = LEVEL_SETTINGS[target.requiredLevel];

    // Step 1 for every identity before step 2 for any: no identity of the
    // person may still finish a password-only sign-in while another's
    // sessions are already ended.
    for (const subject of subjects) {
      for (const role of settings.roles) await this.provider.addLoginPolicyRole(subject, role);
    }
    await this.endSessions(subjects, input);
    // Step 3 repeats until a listing taken after ending sessions is empty:
    // then no session is alive and no factor exists, and the realm lets
    // nobody sign in without one, so nothing can be added any more.
    let clean = false;
    for (let round = 0; round < MAX_CLEANUP_ROUNDS && !clean; round += 1) {
      clean = true;
      for (const subject of subjects) {
        for (const factor of await this.provider.listSecondFactors(subject)) {
          clean = false;
          await this.provider.deleteCredential(subject, factor.id);
        }
      }
      if (!clean) await this.endSessions(subjects, input);
    }
    // Someone keeps enrolling factors: fail, so the retry starts again.
    if (!clean) throw new MfaEnrolmentRaceError();
    for (const subject of subjects) {
      await this.provider.sendEnrolmentLink(
        subject,
        settings.action,
        ENROLMENT_LINK_LIFESPAN_SECONDS,
      );
    }
    return { outcome: 'enrolment_sent', level: target.requiredLevel, accounts: subjects.length };
  }

  private async endSessions(subjects: readonly string[], grant: GrantJobRequest): Promise<void> {
    for (const subject of subjects) await this.provider.endAllSessions(subject);
    await this.store.revokeGranteeTokens(grant.tenantId, grant.grantId);
  }
}

/**
 * Keeps the Keycloak login-policy roles in step with the person's grants
 * after a revocation lowered the needed level (milestone row 12). It always
 * adds the role that must stay before it removes a stronger one (plugin
 * finding 1): a remaining MFA role keeps `ivu-mfa-required`, mapped
 * directly, then `ivu-mfa-phishing-resistant` goes; no MFA role left removes
 * both. A rising level is the MfaEnrolmentJob's work, never this job's.
 */
export class LoginPolicySyncJob {
  // The worker runs it under the person's IdentityJobLock (task 14), so it
  // never reads a level that a concurrent job is about to change (R2-N3).
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: IdentityProviderAdmin,
    private readonly issuer: string,
  ) {}

  async run(input: GrantJobRequest): Promise<{ readonly level: AuthenticationLevel | 'unknown' }> {
    const target = await this.store.grantTarget(input.tenantId, input.grantId);
    if (target === undefined) return { level: 'unknown' };
    const level = target.requiredLevel;
    const subjects = target.identities
      .filter((identity) => identity.issuer === this.issuer)
      .map((identity) => identity.subject);
    for (const subject of subjects) {
      if (level === 'phishing_resistant') continue;
      if (level === 'mfa') {
        await this.provider.addLoginPolicyRole(subject, 'ivu-mfa-required');
        await this.provider.removeLoginPolicyRole(subject, 'ivu-mfa-phishing-resistant');
      } else {
        await this.provider.removeLoginPolicyRole(subject, 'ivu-mfa-phishing-resistant');
        await this.provider.removeLoginPolicyRole(subject, 'ivu-mfa-required');
      }
    }
    return { level };
  }
}
