import { ConflictException } from '@nestjs/common';
import type { OffboardingStepResult } from '@ivu/contracts';
import type {
  Database,
  PersonalDataKeyStore,
  TransactionContext,
} from '../../../../platform/index.js';
import {
  deleteOffboardingLead,
  offboardingLeadCounts,
  offboardingLeads,
} from '../../../admissions/index.js';
import { errorText, type OffboardingOutcome, type OffboardingWrite } from './offboarding-access.js';
import type { EvidenceInput } from './offboarding-checklist.js';
import { stampStep } from './offboarding-steps.js';

// The local-copies step of the checklist (Milestone 1 task 52; TEN-09
// "securely delete eligible local copies"; D14; task 46 legal holds).

/**
 * Destroys the key of every unconverted lead, one lead per transaction:
 * the claim holds the holds lock while the key is destroyed and the shred
 * recorded, so a hold placed meanwhile waits and the evidence never calls a
 * destroyed key "kept" (task 46). A lead converted meanwhile is skipped
 * (its row was locked). Stops at a tenant legal hold.
 */
async function shredLeads(
  db: Database,
  keyStore: PersonalDataKeyStore,
  context: TransactionContext,
  tenantId: string,
): Promise<{ readonly shredded: number; readonly held: boolean }> {
  const leads = await offboardingLeads(db, context, tenantId);
  const eligible = leads.filter((lead) => !lead.converted);
  // TODO(M1-14): batch the claims before the cloud key store.
  let held = false;
  let shredded = 0;
  for (const lead of eligible) {
    try {
      const done = await deleteOffboardingLead(db, context, tenantId, lead.leadId, (dek) =>
        keyStore.destroyDataKey(dek),
      );
      if (done) shredded += 1;
    } catch (error) {
      if (errorText(error).includes('privacy.tenant_on_hold:')) {
        held = true;
        break;
      }
      throw error;
    }
  }
  return { shredded, held };
}

/** What was deleted and what HQ keeps, with its basis. */
function localCopyEvidence(counts: {
  readonly shredded: number;
  readonly unshredded: number;
  readonly converted: number;
}): EvidenceInput[] {
  return [
    { category: 'lead_personal_data', disposition: 'deleted', itemCount: counts.shredded },
    ...(counts.unshredded > 0
      ? [
          {
            category: 'lead_personal_data',
            disposition: 'retained' as const,
            itemCount: counts.unshredded,
            // Under a hold the deletion is pending: the admissions worker
            // deletes these leads once the hold is released (D14).
            basisCode: 'legal_hold_deletion_pending',
          },
        ]
      : []),
    {
      category: 'converted_leads',
      disposition: 'retained',
      itemCount: counts.converted,
      basisCode: 'admissions_record',
    },
    {
      category: 'student_academic_record',
      disposition: 'retained',
      itemCount: null,
      basisCode: 'authoritative_record',
    },
    {
      category: 'financial_records',
      disposition: 'retained',
      itemCount: null,
      basisCode: 'financial_retention',
    },
    {
      category: 'audit_events',
      disposition: 'retained',
      itemCount: null,
      basisCode: 'legal_audit_evidence',
    },
  ];
}

/**
 * Deletes the eligible local copies (TEN-09 "securely delete eligible local
 * copies"): the data key of every lead that never became an application is
 * destroyed, so its name and contact are unreadable (D14). Nothing is
 * deleted while the franchise or a centre is under a legal hold (task 46).
 * What HQ keeps is recorded with its basis: the student record (HQ's
 * authoritative record, FMS-09), the financial records and the audit
 * evidence (legal retention), and the converted leads with the applicants'
 * admissions records.
 */
export function deleteOffboardingLocalCopies(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'local_copies', async (context) => {
    const { shredded, held } = await shredLeads(db, keyStore, context, write.tenantId);
    // The evidence is the final state, so a retry still counts every lead.
    const counts = await offboardingLeadCounts(db, context, write.tenantId);
    // Without a hold every unconverted lead must be gone before the stamp
    // (a lead that appeared meanwhile: run the step again).
    if (!held && counts.unshredded > 0) {
      throw new ConflictException({ code: 'core.offboarding_leads_left' });
    }
    return { changed: shredded, evidence: localCopyEvidence(counts) };
  });
}
