import { sql } from 'drizzle-orm';
import {
  normalizeEmail,
  normalizePhone,
  personKeyId,
  storedCiphertext,
  type ContextTransaction,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// Persons and their personal data (database design D14; data model 2.2,
// 2.19.3, 2.19.10; threat model PG-10, TOP-3, TOP-8; Milestone 0 task 12).
// Personal data is encrypted here, through the key-store interface, before
// it reaches the database: each person gets their own data key, and the
// email and phone get keyed HMAC blind indexes so a person can be found by
// email without decrypting anything. The database stores only envelopes
// and HMACs, and only the core.* definer functions write them.

/** Personal data of a new person, in clear text only inside this process. */
export interface PersonalData {
  readonly email: string;
  readonly givenName: string;
  readonly familyName: string;
  readonly phone?: string;
}

interface EncryptedPersonalData {
  readonly dekId: string;
  readonly givenName: Buffer;
  readonly familyName: Buffer;
  readonly email: Buffer;
  readonly emailHmac: Buffer;
  readonly phone: Buffer | null;
  readonly phoneHmac: Buffer | null;
  readonly hmacKeyVersion: number;
}

async function encryptPersonalData(
  keyStore: PersonalDataKeyStore,
  data: PersonalData,
): Promise<EncryptedPersonalData> {
  const email = normalizeEmail(data.email);
  const phone = data.phone === undefined ? undefined : normalizePhone(data.phone);
  const dekId = await keyStore.createDataKey();
  const keyId = personKeyId(dekId);
  const seal = async (value: string): Promise<Buffer> =>
    Buffer.from((await keyStore.encrypt(keyId, Buffer.from(value, 'utf8'))).bytes);
  const emailIndex = await keyStore.blindIndex('email', email);
  const phoneIndex = phone === undefined ? undefined : await keyStore.blindIndex('phone', phone);
  return {
    dekId,
    givenName: await seal(data.givenName),
    familyName: await seal(data.familyName),
    email: await seal(email),
    emailHmac: emailIndex.hmac,
    phone: phone === undefined ? null : await seal(phone),
    phoneHmac: phoneIndex?.hmac ?? null,
    hmacKeyVersion: emailIndex.keyVersion,
  };
}

/**
 * The identity provider's email claims of a verified token. Only these may
 * set a registered person's email: never a request body (IDN-3; review S3).
 */
export interface VerifiedEmailClaims {
  readonly email: string;
  /** Keycloak's `email_verified` claim; registration refuses anything but true. */
  readonly emailVerified: true;
}

/** A self-registered person (applicant client; verified email first, IDN-3). */
export interface RegisterPersonInput {
  /** From the verified token, never from the request body. */
  readonly issuer: string;
  readonly subject: string;
  /**
   * From the verified token's claims only: POST /v1/registrations reads
   * `email` and `email_verified` from the Keycloak access token of the
   * applicant client (self-registration.ts); the body never carries them.
   */
  readonly verifiedEmail: VerifiedEmailClaims;
  readonly givenName: string;
  readonly familyName: string;
}

/** Thrown when registration gets an email the identity provider has not verified. */
export class UnverifiedEmailError extends Error {
  override readonly name = 'UnverifiedEmailError';
}

/**
 * Creates a self-registered person and their account (core.register_person).
 * Run it in a transaction whose context has no person and no tenants.
 * @returns the new person id.
 */
export async function registerPerson(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  input: RegisterPersonInput,
): Promise<string> {
  // A runtime check too: the type cannot stop a cast or plain JavaScript.
  if ((input.verifiedEmail.emailVerified as boolean) !== true) {
    throw new UnverifiedEmailError('identity.email_not_verified');
  }
  const pii = await encryptPersonalData(keyStore, {
    email: input.verifiedEmail.email,
    givenName: input.givenName,
    familyName: input.familyName,
  });
  // No identity HMAC yet: it needs the birth date, which only an
  // application gives; the submission sets it (indexOwnIdentity(), task 25;
  // decision log 2026-12-19, review D4).
  const result = await tx.execute<{ id: string }>(
    sql`SELECT core.register_person(${input.issuer}, ${input.subject}, NULL, NULL,
                                    ${pii.dekId}::uuid, ${pii.givenName}, ${pii.familyName},
                                    ${pii.email}, ${pii.emailHmac},
                                    ${pii.hmacKeyVersion})::text AS id`,
  );
  return result.rows[0]!.id;
}

/**
 * A new staff person for a tenant in the caller's scope. The email is typed
 * in by an administrator: it stays unverified and can never accept an
 * invitation (review S3).
 */
export interface CreateStaffPersonInput extends PersonalData {
  readonly tenantId: string;
  readonly kind: 'staff' | 'contractor' | 'owner';
  readonly title?: string;
  /** End of a fixed-term membership. */
  readonly validTo?: Date;
}

/**
 * Creates the person, their encrypted personal data and their membership in
 * one call (core.create_staff_person): no existing person can be attached.
 */
export async function createStaffPerson(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  input: CreateStaffPersonInput,
): Promise<{ readonly personId: string; readonly membershipId: string }> {
  const pii = await encryptPersonalData(keyStore, input);
  // Staff get no identity HMAC: duplicate detection covers applicants, whose
  // submission gives the birth date (task 25, review D4).
  const result = await tx.execute<{ person_id: string; membership_id: string }>(
    sql`SELECT new_person_id::text AS person_id, new_membership_id::text AS membership_id
          FROM core.create_staff_person(${input.tenantId}::uuid, ${input.kind},
                                        ${input.title ?? null}, NULL, NULL, ${pii.dekId}::uuid,
                                        ${pii.givenName}, ${pii.familyName}, ${pii.email},
                                        ${pii.emailHmac}, ${pii.phone}, ${pii.phoneHmac},
                                        ${pii.hmacKeyVersion},
                                        ${input.validTo?.toISOString() ?? null}::timestamptz)`,
  );
  const row = result.rows[0]!;
  return { personId: row.person_id, membershipId: row.membership_id };
}

/**
 * Persons visible to the caller (row-level security) whose email matches,
 * found by its blind index: nothing is decrypted (D14).
 */
export async function findPersonsByEmail(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  email: string,
): Promise<string[]> {
  const index = await keyStore.blindIndex('email', normalizeEmail(email));
  const result = await tx.execute<{ person_id: string }>(
    sql`SELECT p.person_id::text FROM core.person_pii p
         WHERE p.email_hmac = ${index.hmac} ORDER BY p.person_id`,
  );
  return result.rows.map((row) => row.person_id);
}

/**
 * The person's name, if visible to the caller. Each value is decrypted
 * through the key store, which meters decrypt calls per principal.
 */
export async function readPersonName(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  personId: string,
): Promise<{ readonly givenName: string; readonly familyName: string } | undefined> {
  const result = await tx.execute<{
    dek_id: string;
    given_name_enc: Buffer | null;
    family_name_enc: Buffer | null;
  }>(
    sql`SELECT p.dek_id::text, p.given_name_enc, p.family_name_enc FROM core.person_pii p
         WHERE p.person_id = ${personId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  const open = async (bytes: Buffer | null): Promise<string> =>
    bytes === null
      ? ''
      : (await keyStore.decrypt(principal, storedCiphertext(row.dek_id, bytes))).toString('utf8');
  return { givenName: await open(row.given_name_enc), familyName: await open(row.family_name_enc) };
}
