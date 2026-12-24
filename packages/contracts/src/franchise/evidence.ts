import * as z from 'zod';

// Evidence downloads for the approvers of a franchise case (Milestone 1
// task 6b; owner decision 2026-12-23, milestone Decisions 53; FMS-05,
// FMS-06, FMS-07, HEF-12). An HQ approver who decides a case downloads a
// file linked to that case, read-only, through a short-lived presigned GET
// (the response is FileDownloadSchema of the files contract): the
// due-diligence evidence of an application, the signed document of an
// agreement version, the teach-out plan document, the funding letter of a
// funding check, and the checklist and staff-check evidence of a
// franchise's activation. Each route answers only while the case is open
// for decision and never to its requester or preparer; every link is
// audited before it is issued. Paths carry ids only (API-1, API-4).

const UUID = z.uuid();

/** Path of a due-diligence evidence file of a franchise application. */
export const ApplicationEvidenceParamsSchema = z.strictObject({
  applicationId: UUID,
  fileId: UUID,
});

/** Path of the signed document of an agreement version. */
export const AgreementEvidenceParamsSchema = z.strictObject({
  tenantId: UUID,
  versionId: UUID,
  fileId: UUID,
});

/** Path of the document of a teach-out plan. */
export const TeachOutPlanEvidenceParamsSchema = z.strictObject({
  tenantId: UUID,
  planId: UUID,
  fileId: UUID,
});

/** Path of the evidence of a teach-out funding check. */
export const FundingEvidenceParamsSchema = z.strictObject({
  tenantId: UUID,
  planId: UUID,
  checkId: UUID,
  fileId: UUID,
});

/** Path of a checklist or staff-check evidence file of a franchise's onboarding. */
export const OnboardingEvidenceParamsSchema = z.strictObject({
  tenantId: UUID,
  fileId: UUID,
});
