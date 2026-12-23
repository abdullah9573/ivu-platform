import { sql } from 'drizzle-orm';
import {
  storedCiphertext,
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// What other modules learn about the signed-in person's own record
// (Milestone 1 task 24; D9: modules read core.person_pii only through the
// identity module). Each read runs in a core-only transaction in the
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
