import { sql } from 'drizzle-orm';
import {
  storedCiphertext,
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { identityIndexInput } from '../domain/identity-index.js';

// What other modules learn about, and set on, the signed-in person's own
// record (Milestone 1 tasks 24 and 25; D9: modules read core.person_pii
// only through the identity module). Each read runs in a core-only transaction in the
// person's own self scope, so it can never reach another person's row.

/**
 * The signed-in person's own data key id (core.person_pii.dek_id), under
 * which a module encrypts the person's own answers (D14), or undefined when
 * the person has no record.
 */
export async function readOwnDataKeyId(
  db: Database,
  personId: string,
): Promise<string | undefined> {
  return withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, async (tx) => {
    const result = await tx.execute<{ dek_id: string }>(
      sql`SELECT p.dek_id::text FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
    );
    return result.rows[0]?.dek_id;
  });
}

/**
 * The signed-in person's own email address, only when the identity provider
 * verified it (IDN-3), decrypted for the person themself; undefined
 * otherwise (no record, no address, not verified, or erased).
 */
export async function readOwnVerifiedEmail(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
): Promise<string | undefined> {
  const row = await withTransactionContext(
    db,
    { tenantIds: [], personId, scopeAll: false },
    async (tx) => {
      const result = await tx.execute<{ dek_id: string; email_enc: Buffer | null }>(
        sql`SELECT p.dek_id::text, p.email_enc FROM core.person_pii p
             WHERE p.person_id = ${personId}::uuid AND p.email_verified_at IS NOT NULL`,
      );
      return result.rows[0];
    },
  );
  if (row?.email_enc == null) return undefined;
  const plain = await keyStore.decrypt(
    { kind: 'person', id: personId },
    storedCiphertext(row.dek_id, row.email_enc),
  );
  return plain.toString('utf8');
}

/**
 * Sets the signed-in applicant's identity HMAC after their submission
 * (Milestone 1 task 25; D14, D23): the keyed HMAC of their own name (read
 * and decrypted here, in their own scope) and the birth date they gave,
 * stored through core.index_applicant_identity(), which refuses unless the
 * application is the caller's and submitted. Nothing is stored when the
 * name or date is missing or the person is erased. The HMAC key never
 * leaves the key store (PG-10). Safe to repeat.
 * @returns whether an HMAC was computed and handed to core.
 */
export async function indexOwnIdentity(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
  applicationId: string,
  birthDate: string,
): Promise<boolean> {
  const context = { tenantIds: [], personId, scopeAll: false };
  const row = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      dek_id: string;
      given_name_enc: Buffer | null;
      family_name_enc: Buffer | null;
    }>(
      sql`SELECT p.dek_id::text, p.given_name_enc, p.family_name_enc FROM core.person_pii p
           WHERE p.person_id = ${personId}::uuid`,
    );
    return result.rows[0];
  });
  if (row?.given_name_enc == null || row.family_name_enc == null) return false;
  const principal = { kind: 'person', id: personId } as const;
  const open = async (bytes: Buffer): Promise<string> =>
    (await keyStore.decrypt(principal, storedCiphertext(row.dek_id, bytes))).toString('utf8');
  const input = identityIndexInput({
    givenName: await open(row.given_name_enc),
    familyName: await open(row.family_name_enc),
    birthDate,
  });
  if (input === undefined) return false;
  const index = await keyStore.blindIndex('identity', input);
  await withTransactionContext(db, context, (tx) =>
    tx.execute(
      sql`SELECT core.index_applicant_identity(${applicationId}::uuid, ${index.hmac}::bytea,
                                               ${index.keyVersion}::integer)`,
    ),
  );
  return true;
}

/**
 * Clears the signed-in person's identity HMAC once none of their
 * applications is live any more (core.unindex_applicant_identity()), so a
 * withdrawn applicant never matches as a duplicate (task 25). Safe to repeat.
 */
export async function unindexOwnIdentity(db: Database, personId: string): Promise<void> {
  await withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, (tx) =>
    tx.execute(sql`SELECT core.unindex_applicant_identity()`),
  );
}
