import type { Database, PersonalDataKeyStore } from '../../../../platform/index.js';
import { exportAccommodations } from '../../../sis/index.js';
import { privacyProblem, staffContext, type PrivacyCaller } from '../../shared/privacy-access.js';
import type { CollectedSection } from '../domain/export-package.js';

// The accommodations section of a data-access export (Milestone 1 task 67c;
// SRS SEC-08, NFR-06; D15). sis lists them in an sis-only transaction (D9)
// only for an access request in progress and audits the read; the details
// are decrypted for the officer who prepares the export. Each item is the
// subject's own data: the instruction, its dates, an ending or correction,
// never the reason (which stays in the accessibility case) or who recorded
// it.

/** The subject's accommodations as one export section. */
export async function accommodationSection(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: PrivacyCaller,
  subject: { readonly personId: string; readonly requestId: string },
): Promise<CollectedSection> {
  try {
    const accommodations = await exportAccommodations(
      db,
      keyStore,
      staffContext(caller),
      caller.personId,
      subject,
    );
    return {
      category: 'accommodations',
      items: accommodations.map((a) => ({
        id: a.id,
        accommodationType: a.accommodationType,
        label: a.label,
        extraTimeBp: a.extraTimeBp,
        details: a.details,
        validFrom: a.validFrom,
        validTo: a.validTo,
        replacesId: a.replacesId,
        endedAt: a.endedAt,
        endReason: a.endReason,
        detailsErased: a.detailsErased,
      })),
    };
  } catch (error) {
    throw privacyProblem(error);
  }
}
