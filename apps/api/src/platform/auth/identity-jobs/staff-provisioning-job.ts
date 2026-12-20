import { storedCiphertext, type PersonalDataKeyStore } from '../../key-store/key-store.js';
import type { DecryptPrincipal } from '../../key-store/key-store.js';
import type { IdentityProviderAdmin, StaffUserRefusal } from '../keycloak-identity-admin.js';
import type { MembershipJobRequest } from './identity-job-inputs.js';
import type { IdentityJobStore } from './identity-job-store.js';
import { ENROLMENT_LINK_LIFESPAN_SECONDS } from './mfa-enrolment-job.js';

// Keycloak provisioning of administrator-created staff (Milestone 1 task 3;
// decision log 2026-12-19, task 12 review Q3; threat model IDN-3, IDN-4,
// OBX-6). core.create_staff_person() makes a person, their encrypted
// personal data and a `new_person` membership, but no account. This job
// runs once per `core.membership.created` event and acts only on what the
// membership row says now (core.staff_provisioning_target):
//
//   1. find the Keycloak user made for this person, ONLY by the admin-only
//      `ivu_person_id` attribute; if there is none, decrypt the name and
//      email (key store, metered) and create the user with that attribute
//      and the email unverified. An email Keycloak already holds is refused:
//      the job never looks a user up by email and never links to one (Q3),
//      so the refusal is audited and alerted and the administrator
//      investigates; a value Keycloak's user profile refuses (400) is
//      refused the same way (review N1);
//   2. record exactly that (issuer, subject) as the person's account
//      (core.record_provisioned_account, which refuses a second identity);
//   3. while the user has no password, email the setup link
//      (`execute-actions-email`: verify the email, set a password, enrol a
//      one-time code; one hour, decision log 2026-12-17 and 2026-12-18).
//
// Every step is idempotent: a retry finds the user by the attribute or the
// account in the database, and a user who has finished the setup gets no
// further link. The email stays unverified in IVU (person_pii) whatever
// Keycloak records, so it can never accept an invitation (review S3).
// Memberships from invitations, seeds or any other origin are left alone.

/** The decrypt principal of this job (key-store metering per principal). */
export const STAFF_PROVISIONING_PRINCIPAL: DecryptPrincipal = {
  kind: 'service',
  id: 'ivu-worker:staff-provisioning',
};

/** What a run did. */
export type StaffProvisioningResult =
  | { readonly outcome: 'not_applicable' }
  | { readonly outcome: 'refused'; readonly reason: StaffUserRefusal }
  | {
      readonly outcome: 'provisioned';
      readonly subject: string;
      readonly setupLinkSent: boolean;
    };

/** Thrown when the stored personal data is missing; the job is retried, then alerted. */
export class StaffProvisioningDataError extends Error {
  override readonly name = 'StaffProvisioningDataError';
}

/** Creates the Keycloak user of an administrator-created person and sends the setup link. */
export class StaffProvisioningJob {
  /** @param issuer The configured realm issuer: the account is recorded for it only. */
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: IdentityProviderAdmin,
    private readonly keyStore: PersonalDataKeyStore,
    private readonly issuer: string,
  ) {}

  async run(input: MembershipJobRequest): Promise<StaffProvisioningResult> {
    const target = await this.store.staffProvisioningTarget(
      input.tenantId,
      input.membershipId,
      this.issuer,
    );
    // Not an administrator-created membership, ended since, or the person
    // already has another identity: nothing to provision.
    if (target === undefined || !target.eligible) return { outcome: 'not_applicable' };
    if (target.accountSubject === undefined && target.hasOtherAccount) {
      return { outcome: 'not_applicable' };
    }
    let subject = target.accountSubject;
    if (subject === undefined) {
      subject = await this.provider.findStaffUser(target.personId);
      if (subject === undefined) {
        const created = await this.provider.createStaffUser({
          personId: target.personId,
          ...(await this.open(target.sealed)),
        });
        // Refusals that no retry changes (Q3, review N1): audited, then
        // alerted by the handler; never resolved by looking a user up.
        if (created === 'email_in_use' || created === 'profile_invalid') {
          await this.store.recordStaffProvisioningRefused(
            input.tenantId,
            input.membershipId,
            created,
          );
          return { outcome: 'refused', reason: created };
        }
        subject = created.subject;
      }
      await this.store.recordProvisionedAccount(
        input.tenantId,
        input.membershipId,
        this.issuer,
        subject,
      );
    }
    if (await this.provider.hasPassword(subject)) {
      return { outcome: 'provisioned', subject, setupLinkSent: false };
    }
    await this.provider.sendAccountSetupLink(subject, ENROLMENT_LINK_LIFESPAN_SECONDS);
    return { outcome: 'provisioned', subject, setupLinkSent: true };
  }

  private async open(
    sealed:
      | {
          readonly dekId: string;
          readonly givenName: Buffer | null;
          readonly familyName: Buffer | null;
          readonly email: Buffer | null;
        }
      | undefined,
  ): Promise<{ email: string; givenName: string; familyName: string }> {
    if (
      sealed === undefined ||
      sealed.email === null ||
      sealed.givenName === null ||
      sealed.familyName === null
    ) {
      throw new StaffProvisioningDataError('the person has no stored name or email');
    }
    const decrypt = async (bytes: Buffer): Promise<string> =>
      (
        await this.keyStore.decrypt(
          STAFF_PROVISIONING_PRINCIPAL,
          storedCiphertext(sealed.dekId, bytes),
        )
      ).toString('utf8');
    return {
      email: await decrypt(sealed.email),
      givenName: await decrypt(sealed.givenName),
      familyName: await decrypt(sealed.familyName),
    };
  }
}

/** Sessions that began this soon after the cut-off are ended too (clock skew, R2-N1). */
export const SESSION_START_SKEW_MS = 5_000;

/** Passes of list-and-end before the job reports it incomplete (each pass after the first finds only leftovers). */
export const MAX_SESSION_ROUNDS = 10;

/** What a sign-out run did; a skip is alerted by the handler. */
export type SignOutResult =
  | { readonly outcome: 'ended'; readonly sessionsEnded: number; readonly sessionsKept: number }
  | { readonly outcome: 'incomplete'; readonly sessionsEnded: number }
  | {
      readonly outcome: 'skipped';
      readonly reason: 'account_unknown' | 'other_issuer' | 'no_cutoff';
    };

/**
 * Ends the Keycloak sessions of an account that started at or before its
 * current token cut-off, plus SESSION_START_SKEW_MS (Milestone 1 task 3,
 * security review B1; IDN-4, OPS-05). The API already refuses every token
 * whose last sign-in (`auth_time`) was before the cut-off, also after a
 * refresh; ending the sessions stops Keycloak from minting new ones. The job
 * compares Keycloak's session start, which is never later than the last
 * sign-in, so it may end more sessions than the API refuses, never fewer
 * (review R3-3). The account's CURRENT cut-off is the authority, not the
 * event: the job works however late it runs, and a replayed event never
 * ends a session started after the cut-off. Runs once per
 * `core.account.tokens_revoked` event. Only identities of the configured
 * realm issuer are touched (review N4); every skip, and a run that used up
 * its list passes while still ending sessions, is reported, so the handler
 * raises an alert instead of passing silently.
 */
export class SignOutJob {
  constructor(
    private readonly store: IdentityJobStore,
    private readonly provider: Pick<IdentityProviderAdmin, 'listSessions' | 'endSession'>,
    private readonly issuer: string,
  ) {}

  async run(input: { readonly accountId: string }): Promise<SignOutResult> {
    const target = await this.store.accountSessionTarget(input.accountId);
    if (target === undefined) return { outcome: 'skipped', reason: 'account_unknown' };
    if (target.issuer !== this.issuer) return { outcome: 'skipped', reason: 'other_issuer' };
    const cutOff = target.tokensRevokedBefore;
    if (cutOff === undefined) return { outcome: 'skipped', reason: 'no_cutoff' };
    // A small allowance for clock skew between Keycloak and the database
    // (review R2-N1): ending a session that began a few seconds after the
    // cut-off costs a sign-in; leaving an older one open would not be safe.
    const limit = cutOff.getTime() + SESSION_START_SKEW_MS;
    let ended = 0;
    let kept = 0;
    // Keycloak 26.8 documents no paging on a user's sessions; should a list
    // ever be capped, ending sessions shrinks it, so list again until a pass
    // ends nothing (review R2-N1).
    for (let round = 0; round < MAX_SESSION_ROUNDS; round += 1) {
      kept = 0;
      let endedThisRound = 0;
      for (const session of await this.provider.listSessions(target.subject)) {
        if (session.startedAt.getTime() <= limit) {
          await this.provider.endSession(session.id);
          endedThisRound += 1;
        } else {
          kept += 1;
        }
      }
      ended += endedThisRound;
      if (endedThisRound === 0) break;
      // Every pass still found old sessions: some may be left (review R3-2).
      if (round === MAX_SESSION_ROUNDS - 1) return { outcome: 'incomplete', sessionsEnded: ended };
    }
    return { outcome: 'ended', sessionsEnded: ended, sessionsKept: kept };
  }
}
