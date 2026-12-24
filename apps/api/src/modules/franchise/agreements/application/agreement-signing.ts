import {
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  ApproveAgreementVersionRequest,
  RecordSignedEvidenceRequest,
  WithdrawAgreementVersionRequest,
} from '@ivu/contracts';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { readFileFacts } from '../../../files/index.js';
import { REQUIRED_APPROVALS, approvalBlocker } from '../domain/agreement-rules.js';
import type { ESignatureProvider } from '../domain/e-signature.js';
import {
  insertApproval,
  markAgreementSigned,
  markVersionSigned,
  markVersionWithdrawn,
  readApprovals,
  readContributors,
  setEvidence,
  type VersionRow,
} from '../infrastructure/agreement-store.js';
import {
  agreementContext,
  auditAgreement,
  written,
  type AgreementWrite,
  type VersionOutcome,
} from './agreement-access.js';
import { agreementStep, visibleVersion } from './agreement-views.js';

// Signed evidence, approvals and withdrawal of a draft version (Milestone 1
// task 20; FMS-06, Q-19).

/**
 * Records the signed agreement as the draft's evidence through the
 * ESignatureProvider (milestone Q-19): a checked (`available`) PDF the caller
 * uploaded with purpose `franchise.agreement` in this tenant (task 6:
 * malware scan included). Only before the first approval.
 */
export async function recordSignedEvidence(
  db: Database,
  signatures: ESignatureProvider,
  write: AgreementWrite,
  versionId: string,
  body: RecordSignedEvidenceRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const context = agreementContext(caller, tenantId);
  const facts = await readFileFacts(db, context, tenantId, [body.fileId]);
  const file = facts.get(body.fileId);
  if (
    file === undefined ||
    file.purpose !== 'franchise.agreement' ||
    file.uploadedBy !== caller.personId ||
    file.status !== 'available'
  ) {
    throw new UnprocessableEntityException({ code: 'franchise.evidence_not_checked' });
  }
  // Inside the idempotent work, so a retried request replays the stored
  // answer and never calls the provider again (security review). The
  // version is locked and must take evidence (a draft in scope without
  // approvals) before the provider is called; the request key makes a
  // repeated call answer the same provider record, never a second envelope.
  return agreementStep(db, write, context, async (tx) => {
    const version = await visibleVersion(tx, tenantId, versionId, true);
    if (version.status !== 'draft') {
      throw new ConflictException({
        code:
          version.status === 'withdrawn'
            ? 'franchise.agreement_version_withdrawn'
            : 'franchise.agreement_version_signed',
      });
    }
    if ((await readApprovals(tx, tenantId, versionId)).length > 0) {
      throw new ConflictException({ code: 'franchise.agreement_version_locked' });
    }
    const signature = await signatures.recordSignedDocument({
      tenantId,
      agreementVersionId: versionId,
      fileId: body.fileId,
      requestKey: `${versionId}:${body.fileId}`,
    });
    await setEvidence(tx, {
      tenantId,
      versionId,
      fileId: body.fileId,
      provider: signature.provider,
      reference: signature.reference,
      recordedBy: caller.personId,
    });
    await auditAgreement(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.agreement_version.evidence_recorded',
      versionId,
      route: write.idempotency.route,
    });
    return written(versionId);
  });
}

/**
 * The caller may approve the locked draft: evidence recorded, not its
 * preparer or a contributor, not a second approval of theirs, and the row
 * version and signed document they reviewed. Returns the earlier approvers.
 */
async function assertMayApprove(
  tx: ContextTransaction,
  write: AgreementWrite,
  version: VersionRow,
  body: ApproveAgreementVersionRequest,
): Promise<string[]> {
  if (version.status !== 'draft') {
    throw new ConflictException({ code: 'franchise.agreement_version_signed' });
  }
  const approvers = (await readApprovals(tx, write.tenantId, version.id)).map(
    (approval) => approval.approverPersonId,
  );
  const blocker = approvalBlocker({
    hasEvidence: version.signedFileId !== null,
    preparedBy: version.preparedBy,
    evidenceRecordedBy: version.evidenceRecordedBy,
    contributors: await readContributors(tx, write.tenantId, version.id),
    approvers,
    caller: write.caller.personId,
  });
  if (blocker === 'franchise.approver_is_preparer') {
    throw new ForbiddenException({ code: blocker });
  }
  if (blocker !== null) throw new ConflictException({ code: blocker });
  // The approval binds the content the approver reviewed: the row
  // version and the signed document (commit security review).
  if (version.rowVersion !== body.rowVersion || version.signedFileId !== body.signedFileId) {
    throw new ConflictException({ code: 'franchise.version_conflict' });
  }
  return approvers;
}

/**
 * Records the caller's approval of a complete draft with signed evidence.
 * With the second approval by a different person the version is signed,
 * and a draft agreement with it, in the same transaction (FMS-06, Q-19).
 */
export async function approveAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: ApproveAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  const route = write.idempotency.route;
  return agreementStep(
    db,
    write,
    agreementContext(caller, tenantId),
    async (tx) => {
      const version = await visibleVersion(tx, tenantId, versionId, true);
      const approvers = await assertMayApprove(tx, write, version, body);
      await insertApproval(tx, {
        tenantId,
        versionId,
        approverPersonId: caller.personId,
        signedFileId: body.signedFileId,
        reasonCode: body.reasonCode,
      });
      const event = { tenantId, personId: caller.personId, versionId, route };
      await auditAgreement(tx, {
        ...event,
        action: 'franchise.agreement_version.approved',
        reasonCode: body.reasonCode,
      });
      if (approvers.length + 1 >= REQUIRED_APPROVALS) {
        await markVersionSigned(tx, tenantId, versionId);
        await markAgreementSigned(tx, tenantId, version.agreementId);
        await auditAgreement(tx, { ...event, action: 'franchise.agreement_version.signed' });
      }
      return written(versionId);
    },
    'franchise.agreement_already_approved',
  );
}

/**
 * Withdraws a draft that will not be signed, even after one approval
 * (domain review of task 20): it keeps its parts and approvals as history,
 * its territory rights stop reserving their areas, and the agreement takes
 * a new draft.
 */
export async function withdrawAgreementVersion(
  db: Database,
  write: AgreementWrite,
  versionId: string,
  body: WithdrawAgreementVersionRequest,
): Promise<VersionOutcome> {
  const { caller, tenantId } = write;
  return agreementStep(db, write, agreementContext(caller, tenantId), async (tx) => {
    const version = await visibleVersion(tx, tenantId, versionId, true);
    if (version.status !== 'draft' || !(await markVersionWithdrawn(tx, tenantId, versionId))) {
      throw new ConflictException({ code: 'franchise.agreement_transition_invalid' });
    }
    await auditAgreement(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.agreement_version.withdrawn',
      versionId,
      route: write.idempotency.route,
      reasonCode: body.reasonCode,
    });
    return written(versionId);
  });
}
