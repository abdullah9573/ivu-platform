import type { Accommodation } from '@ivu/contracts';
import {
  KeyStoreError,
  storedCiphertext,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// The rows of the accommodation reads (Milestone 1 tasks 67 and 67c;
// sis.student_accommodations_v2() and sis.export_accommodations(), which
// return the same columns) and the decryption of their details for the
// reader in hand (D15; decrypts metered per principal).

/** One row of the accommodation reads. */
export interface AccommodationRow extends Record<string, unknown> {
  id: string;
  accommodation_type: string;
  label: string | null;
  extra_time_bp: number | null;
  dek_id: string;
  details_enc: Buffer | null;
  valid_from: Date | string;
  valid_to: Date | string | null;
  replaces_id: string | null;
  ended_at: Date | string | null;
  end_reason: Accommodation['endReason'];
  key_destroyed: boolean;
}

/** An instant as the contracts write it, or null. */
export function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/** Decrypts one value for the reader; null when the key is gone (erasure, D14). */
export async function decryptOrNull(
  keyStore: PersonalDataKeyStore,
  readerId: string,
  dekId: string,
  bytes: Buffer,
): Promise<string | null> {
  try {
    const plain = await keyStore.decrypt(
      { kind: 'person', id: readerId },
      storedCiphertext(dekId, bytes),
    );
    return plain.toString('utf8');
  } catch (error) {
    // Only a key the store no longer knows (destroyed, D14) reads as gone;
    // every other key-store fault fails, so an export is never silently
    // incomplete (SEC-08; review of task 67c).
    if (error instanceof KeyStoreError && error.message === 'keystore.key_unknown') return null;
    throw error;
  }
}

/** One accommodation as the contracts describe it, details decrypted for `readerId`. */
export async function accommodationOf(
  keyStore: PersonalDataKeyStore,
  readerId: string,
  row: AccommodationRow,
): Promise<Accommodation> {
  return {
    id: row.id,
    accommodationType: row.accommodation_type,
    label: row.label,
    extraTimeBp: row.extra_time_bp,
    details:
      row.details_enc === null
        ? null
        : await decryptOrNull(keyStore, readerId, row.dek_id, row.details_enc),
    validFrom: iso(row.valid_from)!,
    validTo: iso(row.valid_to),
    replacesId: row.replaces_id,
    endedAt: iso(row.ended_at),
    endReason: row.end_reason,
    detailsErased: row.key_destroyed,
  };
}
