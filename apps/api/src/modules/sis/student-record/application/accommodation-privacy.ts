import type { Accommodation } from '@ivu/contracts';
import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
  type RowKeySweep,
  type TransactionContext,
} from '../../../../platform/index.js';
import { accommodationOf, type AccommodationRow } from './accommodation-rows.js';

// Accommodations under erasure, retention and data-access exports
// (Milestone 1 task 67c; SRS SEC-08, NFR-06; database design D14, D15;
// migration 20261231900300). Each accommodation has its own data key, which
// a person's erasure does not destroy; these helpers destroy those keys for
// the privacy module's approved erasure and for the retention rule
// `accommodation`, and list a person's accommodations for an export. Every
// definer asks privacy again whether the request allows it.

/** An approved erasure: the subject and the request. */
export interface AccommodationErasure {
  readonly personId: string;
  readonly requestId: string;
}

/** Rounds of listing before the erasure gives up for this run. */
const ERASURE_ROUNDS = 5;

async function pendingKeys(
  db: Database,
  context: TransactionContext,
  erasure: AccommodationErasure,
): Promise<string[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ accommodation_id: string }>(
      sql`SELECT k.accommodation_id::text AS accommodation_id
            FROM sis.erasure_accommodation_keys(${erasure.personId}::uuid,
                                                ${erasure.requestId}::uuid) k`,
    );
    return result.rows.map((row) => row.accommodation_id);
  });
}

async function destroyOne(
  db: Database,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  context: TransactionContext,
  erasure: AccommodationErasure,
  id: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ dek_id: string | null }>(
      sql`SELECT sis.destroy_accommodation_key(${id}::uuid, ${erasure.personId}::uuid,
                                               ${erasure.requestId}::uuid)::text AS dek_id`,
    );
    const dekId = result.rows[0]?.dek_id ?? null;
    if (dekId === null) return false;
    await keyStore.destroyDataKey(dekId);
    return true;
  });
}

/**
 * Destroys the key of every accommodation of an erased person, one per
 * transaction (the definer records it and returns the key; the key is
 * destroyed before the commit). It lists again until nothing is left (a
 * row recorded just before the erasure was approved commits before the
 * listing's holds lock; no row is recorded after, the insert guard of
 * migration 20261231900300). Safe to repeat; throws
 * `sis.accommodation_keys_pending` when a key is still undestroyed, so the
 * erasure's key step stays pending. Returns how many it destroyed.
 */
export async function destroyAccommodationKeys(
  db: Database,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  context: TransactionContext,
  erasure: AccommodationErasure,
): Promise<number> {
  let destroyed = 0;
  for (let round = 0; round < ERASURE_ROUNDS; round += 1) {
    const ids = await pendingKeys(db, context, erasure);
    if (ids.length === 0) return destroyed;
    for (const id of ids) {
      if (await destroyOne(db, keyStore, context, erasure, id)) destroyed += 1;
    }
  }
  if ((await pendingKeys(db, context, erasure)).length === 0) return destroyed;
  throw new ConflictException({ code: 'sis.accommodation_keys_pending' });
}

/**
 * A person's accommodations for a data-access export in progress, with the
 * details decrypted for the officer who prepares it (decrypts metered per
 * principal); the read is audited in the database.
 */
export async function exportAccommodations(
  db: Database,
  keyStore: PersonalDataKeyStore,
  context: TransactionContext,
  readerId: string,
  subject: { readonly personId: string; readonly requestId: string },
): Promise<Accommodation[]> {
  const rows = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<AccommodationRow>(
      sql`SELECT a.id::text, a.accommodation_type, a.label, a.extra_time_bp, a.dek_id::text,
                 a.details_enc, a.valid_from, a.valid_to, a.replaces_id::text, a.ended_at,
                 a.end_reason, a.key_destroyed
            FROM sis.export_accommodations(${subject.personId}::uuid,
                                           ${subject.requestId}::uuid) a`,
    );
    return result.rows;
  });
  const accommodations: Accommodation[] = [];
  for (const row of rows) accommodations.push(await accommodationOf(keyStore, readerId, row));
  return accommodations;
}

/** The retention sweep of accommodation keys (rule `accommodation`), as app_worker. */
export const ACCOMMODATION_KEY_SWEEP: RowKeySweep = {
  source: 'sis',
  failureCode: 'accommodation-key-destruction-failed',
  list: 'SELECT accommodation_id FROM sis.retention_accommodation_keys($1::uuid, $2::int)',
  destroy: 'SELECT sis.destroy_accommodation_key_for_retention($1::uuid)::text AS dek_id',
  keyWidth: 1,
};
