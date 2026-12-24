import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { FileDownload, FilePurpose } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  issueReviewerDownload,
  type FileCaller,
  type ObjectStorage,
  type ReviewCase,
} from '../../../files/index.js';
import { readPendingChangeRequester } from '../../../tenancy/index.js';
import { approvalBlocker } from '../../agreements/domain/agreement-rules.js';
import {
  readApprovals,
  readContributors,
  readVersion,
} from '../../agreements/infrastructure/agreement-store.js';
import {
  franchiseBlockers,
  hqContext,
  isUuid,
  tenantStatusOf,
} from '../../onboarding/application/onboarding-common.js';

// The franchise half of the reviewer read rule (Milestone 1 task 6b; owner
// decision 2026-12-23, milestone Decisions 53; FMS-05, FMS-06, FMS-07,
// OPS-05, HEF-12, TEN-01). An HQ approver downloads one evidence file of a
// case they may decide; the files module's issueReviewerDownload() then
// checks the purpose's reviewing permission on the file's tenant, the file
// itself and its clean scan, audits the read and makes the link.
//
// Here, for each kind of case, in the franchise module's own transaction
// (D9; the tenant status and a pending change's requester come from core,
// each in a transaction of its own):
//
// - the file is linked to that case (never any other file of the purpose);
// - the case is open for decision: an application in due diligence, an
//   agreement version that is a draft with its signed document, a draft
//   teach-out plan, a submitted funding check of a plan that is not
//   closed, and a franchise in onboarding with a pending activation;
// - the caller is an eligible approver: never the applicant, the preparer,
//   the evidence recorder or the submitter, never a due-diligence reviewer
//   of the application, and for an activation never its requester nor
//   anyone who prepared part of the onboarding (the same four-eyes rules
//   the decisions keep, tasks 19 to 21).
//
// A case that is missing, closed, outside the caller's scope or not linked
// to the file answers 404 (existence is not revealed); a caller who is on
// the requesting side of a case they can see answers 403
// `franchise.reviewer_is_preparer`. Only HQ approvers read: every route's
// context needs HQ in the caller's scope, so franchise staff never use
// them, and a franchise's files are reached only by HQ grants that inherit
// down (holdsAnyPermission()).

/** The reviewer: the verified person, their scope and their current grants. */
export type EvidenceCaller = FileCaller;

/** What every download needs besides the case. */
interface Download {
  readonly caller: EvidenceCaller;
  readonly fileId: string;
  readonly route: string;
  /** Whether this process serves reviewer downloads (TODO(M1-12); see issueReviewerDownload()). */
  readonly enabled: boolean;
}

/** Refuses before any read where reviewer downloads are off (fail closed, TODO(M1-12)). */
function assertEnabled(input: Download): void {
  if (input.enabled !== true) {
    throw new ServiceUnavailableException({ code: 'files.reviewer_reads_unavailable' });
  }
}

function preparer(): ForbiddenException {
  return new ForbiddenException({ code: 'franchise.reviewer_is_preparer' });
}

/** HQ's own scope, for a case on the HQ tenant (a franchise application). */
function hqOnlyContext(caller: EvidenceCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: [HQ_TENANT_ID], personId: caller.personId, scopeAll: false };
}

function issue(
  db: Database,
  storage: ObjectStorage,
  input: Download & {
    readonly tenantId: string;
    readonly purpose: FilePurpose;
    readonly reviewCase: ReviewCase;
  },
): Promise<FileDownload> {
  return issueReviewerDownload(db, storage, {
    caller: input.caller,
    tenantId: input.tenantId,
    fileId: input.fileId,
    purpose: input.purpose,
    reviewCase: input.reviewCase,
    route: input.route,
    enabled: input.enabled,
  });
}

/**
 * The evidence of a due-diligence check, for the HQ decider of an
 * application in due diligence (FMS-05) who opened and recorded none of
 * its checks (approver != reviewer, task 19).
 */
export async function downloadApplicationEvidence(
  db: Database,
  storage: ObjectStorage,
  input: Download & { readonly applicationId: string },
): Promise<FileDownload> {
  assertEnabled(input);
  const { caller, applicationId, fileId } = input;
  if (!isUuid(applicationId) || !isUuid(fileId)) throw new NotFoundException();
  const found = await withTransactionContext(db, hqOnlyContext(caller), async (tx) => {
    const result = await tx.execute<{
      status: string;
      applicant_person_id: string;
      linked: boolean;
      reviewed: boolean;
    }>(
      sql`SELECT a.status, a.applicant_person_id::text AS applicant_person_id,
                 EXISTS (SELECT 1 FROM franchise.due_diligence_checks d
                          WHERE d.tenant_id = a.tenant_id AND d.application_id = a.id
                            AND d.evidence_file_id = ${fileId}::uuid) AS linked,
                 EXISTS (SELECT 1 FROM franchise.due_diligence_checks d
                          WHERE d.tenant_id = a.tenant_id AND d.application_id = a.id
                            AND (d.reviewer_person_id = ${caller.personId}::uuid
                                 OR d.opened_by = ${caller.personId}::uuid)) AS reviewed
            FROM franchise.applications a
           WHERE a.tenant_id = ${HQ_TENANT_ID}::uuid AND a.id = ${applicationId}::uuid`,
    );
    return result.rows[0];
  });
  if (
    found === undefined ||
    !found.linked ||
    found.status !== 'due_diligence' ||
    found.applicant_person_id === caller.personId
  ) {
    throw new NotFoundException();
  }
  if (found.reviewed) throw preparer();
  return issue(db, storage, {
    ...input,
    tenantId: HQ_TENANT_ID,
    purpose: 'franchise.due_diligence',
    reviewCase: { type: 'franchise.application', id: applicationId },
  });
}

/**
 * The signed document of a draft agreement version, for an HQ approver
 * who prepared, recorded and changed none of it (FMS-06, Q-19); an
 * approver who already approved may read it again until the version is
 * signed.
 */
export async function downloadAgreementEvidence(
  db: Database,
  storage: ObjectStorage,
  input: Download & { readonly tenantId: string; readonly versionId: string },
): Promise<FileDownload> {
  assertEnabled(input);
  const { caller, tenantId, versionId, fileId } = input;
  if (!isUuid(versionId) || !isUuid(fileId)) throw new NotFoundException();
  const blocker = await withTransactionContext(db, hqContext(caller, tenantId), async (tx) => {
    const version = await readVersion(tx, tenantId, versionId);
    if (version?.status !== 'draft' || version.signedFileId !== fileId) {
      throw new NotFoundException();
    }
    return approvalBlocker({
      hasEvidence: true,
      preparedBy: version.preparedBy,
      evidenceRecordedBy: version.evidenceRecordedBy,
      contributors: await readContributors(tx, tenantId, versionId),
      approvers: (await readApprovals(tx, tenantId, versionId)).map(
        (approval) => approval.approverPersonId,
      ),
      caller: caller.personId,
    });
  });
  if (blocker === 'franchise.approver_is_preparer') throw preparer();
  return issue(db, storage, {
    ...input,
    purpose: 'franchise.agreement',
    reviewCase: { type: 'franchise.agreement_version', id: versionId },
  });
}

/** The document of a draft teach-out plan, for the second HQ person who approves it (HEF-12). */
export async function downloadTeachOutPlanDocument(
  db: Database,
  storage: ObjectStorage,
  input: Download & { readonly tenantId: string; readonly planId: string },
): Promise<FileDownload> {
  assertEnabled(input);
  const { caller, tenantId, planId, fileId } = input;
  if (!isUuid(planId) || !isUuid(fileId)) throw new NotFoundException();
  const found = await withTransactionContext(db, hqContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<{ status: string; plan_file_id: string; prepared_by: string }>(
      sql`SELECT p.status, p.plan_file_id::text AS plan_file_id,
                 p.prepared_by::text AS prepared_by
            FROM franchise.teach_out_plans p
           WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${planId}::uuid`,
    );
    return result.rows[0];
  });
  if (found?.status !== 'draft' || found.plan_file_id !== fileId) throw new NotFoundException();
  if (found.prepared_by === caller.personId) throw preparer();
  return issue(db, storage, {
    ...input,
    purpose: 'franchise.teach_out_plan',
    reviewCase: { type: 'franchise.teach_out_plan', id: planId },
  });
}

/**
 * The evidence of a submitted funding check of a plan that is not closed,
 * for HQ finance, who never submitted it (Decisions 37, owner decision
 * 2026-12-23).
 */
export async function downloadFundingEvidence(
  db: Database,
  storage: ObjectStorage,
  input: Download & {
    readonly tenantId: string;
    readonly planId: string;
    readonly checkId: string;
  },
): Promise<FileDownload> {
  assertEnabled(input);
  const { caller, tenantId, planId, checkId, fileId } = input;
  if (!isUuid(planId) || !isUuid(checkId) || !isUuid(fileId)) throw new NotFoundException();
  const found = await withTransactionContext(db, hqContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<{
      status: string;
      evidence_file_id: string;
      submitted_by: string;
      plan_status: string;
    }>(
      sql`SELECT f.status, f.evidence_file_id::text AS evidence_file_id,
                 f.submitted_by::text AS submitted_by, p.status AS plan_status
            FROM franchise.teach_out_funding_checks f
            JOIN franchise.teach_out_plans p ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
           WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${checkId}::uuid
             AND f.plan_id = ${planId}::uuid`,
    );
    return result.rows[0];
  });
  if (
    found?.status !== 'submitted' ||
    found.plan_status === 'closed' ||
    found.evidence_file_id !== fileId
  ) {
    throw new NotFoundException();
  }
  if (found.submitted_by === caller.personId) throw preparer();
  return issue(db, storage, {
    ...input,
    purpose: 'franchise.teach_out_funding',
    reviewCase: { type: 'franchise.funding_check', id: checkId },
  });
}

/**
 * A checklist or staff-check evidence file of a franchise in onboarding
 * whose activation has been requested and waits for its second person
 * (Decision 9), for an HQ person who may approve it: not the requester and
 * nobody who prepared any of the onboarding (franchise.lifecycle_blockers(),
 * FMS-07, OPS-05). Before the request there is no case to decide, so a
 * later requester never reads the evidence of their own case as a
 * reviewer (domain review of task 6b). Every entry of the checklist and
 * the staff checks counts, earlier ones included: the approver reviews how
 * the onboarding got where it is.
 */
export async function downloadOnboardingEvidence(
  db: Database,
  storage: ObjectStorage,
  input: Download & { readonly tenantId: string },
): Promise<FileDownload> {
  assertEnabled(input);
  const { caller, tenantId, fileId } = input;
  if (!isUuid(fileId)) throw new NotFoundException();
  const context = hqContext(caller, tenantId);
  // `onboarding` with a pending change to `active` is an activation; from
  // `suspended` the same change is a reinstatement, which reviews only the
  // plan and its funding.
  if ((await tenantStatusOf(db, context, tenantId)) !== 'onboarding') throw new NotFoundException();
  const requester = await withTransactionContext(db, context, (tx) =>
    readPendingChangeRequester(tx, tenantId, 'active'),
  );
  if (requester === null) throw new NotFoundException();
  const entries = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ purpose: FilePurpose; recorded_by: string }>(
      sql`SELECT 'franchise.onboarding_evidence' AS purpose, t.recorded_by::text AS recorded_by
            FROM franchise.onboarding_tasks t
           WHERE t.tenant_id = ${tenantId}::uuid AND t.evidence_file_id = ${fileId}::uuid
          UNION ALL
          SELECT 'franchise.staff_check' AS purpose, s.recorded_by::text AS recorded_by
            FROM franchise.staff_checks s
           WHERE s.tenant_id = ${tenantId}::uuid AND s.evidence_file_id = ${fileId}::uuid`,
    );
    return result.rows;
  });
  const purpose = entries[0]?.purpose;
  if (purpose === undefined || entries.some((entry) => entry.purpose !== purpose)) {
    throw new NotFoundException();
  }
  if (entries.some((entry) => entry.recorded_by === caller.personId)) throw preparer();
  if (requester === caller.personId) throw preparer();
  const blockers = await franchiseBlockers(db, context, tenantId, 'active', null, caller.personId);
  if (blockers.includes('franchise.activation_approver_is_preparer')) throw preparer();
  return issue(db, storage, {
    ...input,
    purpose,
    reviewCase: { type: 'franchise.activation', id: tenantId },
  });
}
