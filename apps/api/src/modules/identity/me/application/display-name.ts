import { sql } from 'drizzle-orm';
import {
  KeyStoreError,
  storedCiphertext,
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// The `displayName` of GET /v1/me (owner decision 2026-12-19, Q-11;
// Milestone 1 task 2; database design D14; threat model TOP-8). The
// signed-in person's OWN preferred name, or else their given name, decrypted
// for them alone: the read runs in a self-only context (RLS: a person always
// sees their own personal-data row and, with no tenant scope, nobody
// else's), and each decrypt is metered for the person through the key
// store. No copy of the name is stored anywhere and there is no plain
// column (privacy class `pii`, data model 4.3).

/**
 * The caller's display name, or null when they have no name on record or
 * the key store cannot answer (the rest of /v1/me still works; no name is
 * better than no menus).
 */
export async function readOwnDisplayName(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
): Promise<string | null> {
  const row = await withTransactionContext(
    db,
    { tenantIds: [], personId, scopeAll: false },
    async (tx) =>
      (
        await tx.execute<{
          dek_id: string;
          preferred_name_enc: Buffer | null;
          given_name_enc: Buffer | null;
        }>(
          sql`SELECT p.dek_id::text, p.preferred_name_enc, p.given_name_enc
                FROM core.person_pii p
               WHERE p.person_id = ${personId}::uuid`,
        )
      ).rows[0],
  );
  const sealed = row?.preferred_name_enc ?? row?.given_name_enc ?? null;
  if (row === undefined || sealed === null) return null;
  try {
    const name = await keyStore.decrypt(
      { kind: 'person', id: personId },
      storedCiphertext(row.dek_id, sealed),
    );
    return name.toString('utf8').slice(0, 200);
  } catch (error) {
    // A destroyed key (erasure) or no configured key store: no name.
    if (error instanceof KeyStoreError) return null;
    throw error;
  }
}
