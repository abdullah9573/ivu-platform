import { RegisterPersonRequestSchema } from '@ivu/contracts';
import type {
  Database,
  IdentityStore,
  PersonalDataKeyStore,
  Registrant,
} from '../../../../platform/index.js';
import { registerSelf } from './self-registration.js';

// The first sign-in of an applicant (Milestone 1 task 37b (f); milestone
// Decisions 49 and the implementation note of task 37b; threat model IDN-3).
// A person who signed up on Keycloak through the applicant client and
// signs in for the first time has no IVU person yet. GET /v1/me then
// creates it through task 2's self-registration path (registerSelf), with
// the same limits: applicant client only (the sign-in guard), the email only
// from the verified token, one identity one person, self scope only, and the
// registrant rate limit.
//
// Task 2's contract creates a person only with names and never changes them
// on a repeat, so the names come only from the token's `given_name` and
// `family_name` claims: what the person typed on the Keycloak sign-up form.
// They are never identity evidence (an admissions officer confirms identity,
// Decisions 51) and never placeholders: when either is missing or not a
// valid name, nothing is created and the caller is told to register, so the
// web app opens /register, whose POST /v1/registrations takes the typed
// names.

/**
 * The session ended (a Keycloak back-channel logout) after the sign-in guard
 * checked it: nothing is created or returned (security review of task 37b).
 */
export class FirstSignInSessionEndedError extends Error {
  override readonly name = 'FirstSignInSessionEndedError';
}

/** What the first sign-in did. */
export type FirstSignInOutcome =
  | { readonly kind: 'registered'; readonly personId: string; readonly created: boolean }
  | { readonly kind: 'registration_required' };

/**
 * Creates the registrant's person from the name claims of its token, or
 * returns the person it already has. Answers `registration_required`,
 * creating nothing, when the names are missing or invalid. Throws
 * FirstSignInSessionEndedError when the session was logged out meanwhile,
 * and what registerSelf throws (an unverified or non-canonical email, a key
 * store failure).
 */
export async function registerOnFirstSignIn(
  db: Database,
  keyStore: PersonalDataKeyStore,
  identities: IdentityStore,
  registrant: Registrant,
): Promise<FirstSignInOutcome> {
  // A concurrent first call already created the person: return it.
  if (registrant.existingPersonId !== undefined) {
    return { kind: 'registered', personId: registrant.existingPersonId, created: false };
  }
  // The same name rules as POST /v1/registrations (1 to 100 characters, no
  // control or invisible format characters).
  const names = RegisterPersonRequestSchema.safeParse({
    givenName: registrant.givenName,
    familyName: registrant.familyName,
  });
  if (!names.success) return { kind: 'registration_required' };
  // The guard checked the session moments ago; check again right before the
  // write, so a logout that lands in between creates nothing, and so the
  // loser of a race (which reads the winner's account) is held to the same
  // session check (security review of task 37b, nits 1 and 2).
  if (
    await identities.isSessionDenylisted({
      issuer: registrant.issuer,
      sessionId: registrant.sessionId,
    })
  ) {
    throw new FirstSignInSessionEndedError('session ended');
  }
  const registered = await registerSelf(db, keyStore, identities, {
    registrant,
    givenName: names.data.givenName,
    familyName: names.data.familyName,
  });
  return { kind: 'registered', personId: registered.personId, created: registered.created };
}
