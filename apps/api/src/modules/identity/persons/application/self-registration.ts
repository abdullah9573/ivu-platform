import {
  KeyStoreError,
  normalizeEmail,
  withTransactionContext,
  type Database,
  type IdentityStore,
  type PersonalDataKeyStore,
  type Registrant,
} from '../../../../platform/index.js';
import { registerPerson, UnverifiedEmailError } from './persons.js';

// Self-registration (Milestone 1 task 2; threat model IDN-3; decision log
// 2026-12-19: "register_person takes the email only from verified token
// claims with email_verified true"). The person signed in through the
// applicant client; the sign-in guard verified the token and found out
// whether this identity (issuer, subject) already has an account.
//
// One identity, one person: a repeated call returns the person it already
// has and creates nothing, so a retry is always safe without an idempotency
// key (core.accounts is unique on issuer and subject; the app role cannot
// keep idempotency keys for a caller without a person). Two concurrent first
// calls race on that unique key: the loser reads the winner's account.

/** The names come from the body; everything else from the verified token. */
export interface SelfRegistrationInput {
  readonly registrant: Registrant;
  readonly givenName: string;
  readonly familyName: string;
}

/** The registered person and whether this call created it. */
export interface SelfRegistration {
  readonly personId: string;
  readonly created: boolean;
}

/**
 * The token's email is not in its canonical form (Unicode NFC, trimmed,
 * lower case) or is not an address at all (security review S1). Refused
 * instead of silently normalised: the stored email and its blind index must
 * be exactly what Keycloak verified.
 */
export class InvalidEmailError extends Error {
  override readonly name = 'InvalidEmailError';
}

/** True when the email is exactly its normalised form (normalizeEmail). */
function isCanonicalEmail(email: string): boolean {
  try {
    return normalizeEmail(email) === email;
  } catch (error) {
    if (error instanceof KeyStoreError) return false;
    throw error;
  }
}

/** PostgreSQL unique violation: the identity registered in a concurrent call. */
const UNIQUE_VIOLATION = '23505';

function databaseCode(error: unknown): string | undefined {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = value?.code ?? value?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Creates the signed-in identity's person and account (core.register_person),
 * or returns the person it already has. Throws UnverifiedEmailError unless
 * the token carries an email with `email_verified` true, and
 * InvalidEmailError unless that email is already canonical; never reads an
 * email from anywhere else.
 */
export async function registerSelf(
  db: Database,
  keyStore: PersonalDataKeyStore,
  identities: IdentityStore,
  input: SelfRegistrationInput,
): Promise<SelfRegistration> {
  const { registrant } = input;
  if (registrant.existingPersonId !== undefined) {
    return { personId: registrant.existingPersonId, created: false };
  }
  const email = registrant.email;
  if (email === undefined || registrant.emailVerified !== true) {
    throw new UnverifiedEmailError('identity.email_not_verified');
  }
  if (!isCanonicalEmail(email)) throw new InvalidEmailError('identity.email_invalid');
  try {
    const personId = await withTransactionContext(
      db,
      // core.register_person() runs only without a person or scope.
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) =>
        registerPerson(tx, keyStore, {
          issuer: registrant.issuer,
          subject: registrant.subject,
          verifiedEmail: { email, emailVerified: true },
          givenName: input.givenName,
          familyName: input.familyName,
        }),
    );
    return { personId, created: true };
  } catch (error) {
    if (databaseCode(error) === UNIQUE_VIOLATION) {
      const account = await identities.findPersonAccount({
        issuer: registrant.issuer,
        subject: registrant.subject,
      });
      if (account?.status === 'active') return { personId: account.personId, created: false };
    }
    throw error;
  }
}
