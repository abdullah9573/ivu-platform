import * as z from 'zod';
import { FranchiseModelSchema, FranchiseReasonCodeSchema } from './applications.js';

// Franchise agreements, franchise types and territory rights (Milestone 1
// task 20; SRS FMS-02, FMS-03, FMS-06, §27 FranchiseAgreementVersion; data
// model 2.4).
//
// HQ (franchise_director, `franchise.agreement.approve`) prepares a draft
// version of a franchise's agreement under `/v1/tenants/{tenantId}/
// franchise-agreement`: the franchise type, the term and renewal notice, the
// programs the franchise may sell and its permitted services, then its
// territory rights one by one. The signed document is uploaded through
// `POST /v1/tenants/{tenantId}/files` (purpose `franchise.agreement`) and
// recorded as the version's signed evidence; two different HQ people then
// approve, and the version is signed with the second approval (milestone
// Q-19). A signed version never changes; a change is a new version (FMS-06).
// Request schemas are strict: the tenant, the preparer, the approvers and
// every status come from the server, never from the body (API-1, API-4).

const UUID = z.uuid();
const CIVIL_DATE = z.iso.date();
const INSTANT = z.iso.datetime({ offset: true });

/** The franchise type of an agreement version (FMS-02); `master` is not open in Phase 1. */
export const FranchiseTypeSchema = FranchiseModelSchema;

/** Where an agreement stands; `active`, `expired` and `terminated` come with tasks 21 and 50 to 52. */
export const AgreementStatusSchema = z.enum(['draft', 'signed', 'active', 'expired', 'terminated']);

/** Where a version stands: a draft until two HQ approvals sign it, or withdrawn unsigned. */
export const AgreementVersionStatusSchema = z.enum(['draft', 'signed', 'withdrawn']);

/** A permitted service (FMS-02); an online-only franchise never has `centre_operations`. */
export const AgreementServiceSchema = z.enum([
  'recruitment',
  'admissions_support',
  'learner_support',
  'centre_operations',
  'exam_invigilation',
]);

/** Whether a territory right is exclusive (FMS-03). */
export const TerritoryExclusivitySchema = z.enum(['exclusive', 'non_exclusive']);

/** Whether the franchise may recruit the area's students online (FMS-03). */
export const OnlineRecruitmentRuleSchema = z.enum(['allowed', 'not_allowed']);

/** A program the version may sell, with an optional student cap. */
export const AgreementProgramSchema = z.strictObject({
  programId: UUID,
  capacity: z.number().int().min(1).max(1_000_000).nullable(),
});

/** A program as entered; `capacity` absent or null for no cap. */
export const AgreementProgramInputSchema = z.strictObject({
  programId: UUID,
  capacity: z.number().int().min(1).max(1_000_000).nullable().optional(),
});

const PROGRAMS = z
  .array(AgreementProgramInputSchema)
  .max(100)
  .refine((items) => new Set(items.map((item) => item.programId)).size === items.length, {
    message: 'each program once',
  });
const SERVICES = z
  .array(AgreementServiceSchema)
  .max(5)
  .refine((items) => new Set(items).size === items.length, { message: 'each service once' });

/** Body of POST /v1/tenants/{tenantId}/franchise-agreement/versions: a new draft version. */
export const CreateAgreementVersionRequestSchema = z.strictObject({
  franchiseType: FranchiseTypeSchema,
  effectiveFrom: CIVIL_DATE,
  expiresOn: CIVIL_DATE,
  /** Days before expiry that renewal notices start (FMS-10). */
  renewalNoticeDays: z.number().int().min(1).max(730),
  programs: PROGRAMS,
  services: SERVICES,
});

/**
 * Body of PATCH .../versions/{versionId}: terms of a draft no one has
 * approved and that has no signed evidence yet; `programs` and `services`,
 * when given, replace the whole list.
 */
export const UpdateAgreementVersionRequestSchema = z
  .strictObject({
    rowVersion: z.number().int().min(1),
    franchiseType: FranchiseTypeSchema.optional(),
    effectiveFrom: CIVIL_DATE.optional(),
    expiresOn: CIVIL_DATE.optional(),
    renewalNoticeDays: z.number().int().min(1).max(730).optional(),
    programs: PROGRAMS.optional(),
    services: SERVICES.optional(),
  })
  .refine((body) => Object.keys(body).length > 1, { message: 'nothing to change' });

/** Body of POST .../versions/{versionId}/territory-rights. */
export const GrantTerritoryRightRequestSchema = z.strictObject({
  /** A franchise.territories area (reference data). */
  territoryId: UUID,
  exclusivity: TerritoryExclusivitySchema,
  onlineRecruitmentRule: OnlineRecruitmentRuleSchema.default('allowed'),
  /** Defaults to the start of the version's term. */
  validFrom: INSTANT.optional(),
  /** Defaults to the end of the version's term (exclusive). */
  validTo: INSTANT.optional(),
});

/** Body of POST .../versions/{versionId}/signed-evidence. */
export const RecordSignedEvidenceRequestSchema = z.strictObject({
  /** The signed agreement: a checked PDF the caller uploaded with purpose `franchise.agreement` in this tenant. */
  fileId: UUID,
});

/**
 * Body of POST .../versions/{versionId}/approve: the row version and the
 * signed document the approver reviewed; a version changed since answers
 * 409 `franchise.version_conflict`.
 */
export const ApproveAgreementVersionRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1),
  signedFileId: UUID,
  reasonCode: FranchiseReasonCodeSchema,
});

/** Body of POST .../versions/{versionId}/withdraw: a draft that will not be signed. */
export const WithdrawAgreementVersionRequestSchema = z.strictObject({
  reasonCode: FranchiseReasonCodeSchema,
});

/** Path of the agreement routes. */
export const AgreementTenantParamsSchema = z.strictObject({ tenantId: UUID });

/** Path of one version. */
export const AgreementVersionParamsSchema = z.strictObject({ tenantId: UUID, versionId: UUID });

/** Path of one territory right. */
export const TerritoryRightParamsSchema = z.strictObject({
  tenantId: UUID,
  versionId: UUID,
  rightId: UUID,
});

/** A territory right as returned. */
export const TerritoryRightSchema = z.strictObject({
  id: UUID,
  territoryId: UUID,
  countryCode: z.string(),
  areaCode: z.string(),
  exclusivity: TerritoryExclusivitySchema,
  onlineRecruitmentRule: OnlineRecruitmentRuleSchema,
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime(),
});

/** The signed evidence of a version (milestone Q-19). */
export const SignedEvidenceSchema = z.strictObject({
  fileId: UUID,
  provider: z.string(),
  reference: z.string(),
  recordedBy: UUID,
  recordedAt: z.iso.datetime(),
});

/** One HQ approval (FMS-06 approval history). */
export const AgreementApprovalSchema = z.strictObject({
  approverPersonId: UUID,
  /** The signed document the approver reviewed. */
  signedFileId: UUID,
  reasonCode: z.string(),
  approvedAt: z.iso.datetime(),
});

/** An agreement version with its parts. */
export const AgreementVersionSchema = z.strictObject({
  id: UUID,
  agreementId: UUID,
  versionNo: z.number().int(),
  status: AgreementVersionStatusSchema,
  franchiseType: FranchiseTypeSchema,
  effectiveFrom: CIVIL_DATE,
  expiresOn: CIVIL_DATE,
  renewalNoticeDays: z.number().int(),
  /** The first day of renewal notices: expiry minus the notice days. */
  renewalNoticeOn: CIVIL_DATE,
  subFranchisingAllowed: z.boolean(),
  preparedBy: UUID,
  programs: z.array(AgreementProgramSchema),
  services: z.array(AgreementServiceSchema),
  territoryRights: z.array(TerritoryRightSchema),
  signedEvidence: SignedEvidenceSchema.nullable(),
  approvals: z.array(AgreementApprovalSchema),
  signedAt: z.iso.datetime().nullable(),
  rowVersion: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** One line of an agreement's version list. */
export const AgreementVersionSummarySchema = z.strictObject({
  id: UUID,
  versionNo: z.number().int(),
  status: AgreementVersionStatusSchema,
  franchiseType: FranchiseTypeSchema,
  effectiveFrom: CIVIL_DATE,
  expiresOn: CIVIL_DATE,
  renewalNoticeOn: CIVIL_DATE,
  signedAt: z.iso.datetime().nullable(),
});

/** A franchise's agreement and its versions, newest first. */
export const FranchiseAgreementSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  applicationId: UUID,
  status: AgreementStatusSchema,
  versions: z.array(AgreementVersionSummarySchema).max(1000),
  createdAt: z.iso.datetime(),
});

/** A franchise type. */
export type FranchiseType = z.infer<typeof FranchiseTypeSchema>;
/** A permitted service. */
export type AgreementService = z.infer<typeof AgreementServiceSchema>;
/** Body of a new draft version. */
export type CreateAgreementVersionRequest = z.infer<typeof CreateAgreementVersionRequestSchema>;
/** Body of a draft change. */
export type UpdateAgreementVersionRequest = z.infer<typeof UpdateAgreementVersionRequestSchema>;
/** Body of a territory right. */
export type GrantTerritoryRightRequest = z.infer<typeof GrantTerritoryRightRequestSchema>;
/** Body of the signed evidence. */
export type RecordSignedEvidenceRequest = z.infer<typeof RecordSignedEvidenceRequestSchema>;
/** Body of a withdrawal. */
export type WithdrawAgreementVersionRequest = z.infer<typeof WithdrawAgreementVersionRequestSchema>;
/** Body of an approval. */
export type ApproveAgreementVersionRequest = z.infer<typeof ApproveAgreementVersionRequestSchema>;
/** A territory right. */
export type TerritoryRight = z.infer<typeof TerritoryRightSchema>;
/** An agreement version. */
export type AgreementVersion = z.infer<typeof AgreementVersionSchema>;
/** A version list line. */
export type AgreementVersionSummary = z.infer<typeof AgreementVersionSummarySchema>;
/** A franchise agreement. */
export type FranchiseAgreement = z.infer<typeof FranchiseAgreementSchema>;
/** An agreement status. */
export type AgreementStatus = z.infer<typeof AgreementStatusSchema>;
/** A version status. */
export type AgreementVersionStatus = z.infer<typeof AgreementVersionStatusSchema>;
