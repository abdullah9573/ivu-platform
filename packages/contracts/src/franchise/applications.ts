import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Franchise applications and due diligence (Milestone 1 task 19; SRS FMS-04,
// FMS-05, FMS-08, §27 `POST /v1/franchise-applications`; data model 2.4).
//
// An applicant signed in through the applicant client starts a draft, fills
// it in (company, beneficial owners, documents uploaded through
// `POST /v1/me/files` and checked for malware), submits it and may withdraw
// it; their routes are under `/v1/franchise-applications` (create) and
// `/v1/me/franchise-applications` (everything else: their own applications
// only, 404 for anyone else's). HQ reviewers open the four due-diligence
// checks and record each one; an HQ decider who recorded none of them
// approves or rejects. Request schemas are strict: the applicant, the
// tenants, the statuses and every decider come from the server, never from
// the body (threat model API-1, API-4).

const UUID = z.uuid();

/** Text a person types: no control characters. */
function plainText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u);
}

/** A reason code: a lower-case code, never free text (audit and the timeline carry it). */
export const FranchiseReasonCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * The franchise model the applicant asks for (FMS-02): online support only,
 * a physical support centre, a hybrid centre, or a country master partner.
 * `master` is shown but not open in Phase 1 (SRS §27 phase order).
 */
export const FranchiseModelSchema = z.enum(['online', 'support_centre', 'hybrid', 'master']);

/**
 * Where an application stands (FMS-08: `draft` is the prospect, `submitted`
 * the applicant, then due diligence and the decision).
 */
export const FranchiseApplicationStatusSchema = z.enum([
  'draft',
  'submitted',
  'due_diligence',
  'approved',
  'rejected',
  'withdrawn',
]);

/** What an attached document evidences (FMS-05). */
export const ApplicationDocumentKindSchema = z.enum([
  'legal_entity',
  'business_plan',
  'reference',
  'funding',
  'jurisdictional',
  'ownership',
  'other',
]);

/** The four HQ due-diligence checks (FMS-05). */
export const DueDiligenceCheckTypeSchema = z.enum(['risk', 'finance', 'legal', 'academic']);

/** Where a check stands; only `passed` on all four lets HQ approve. */
export const DueDiligenceCheckStatusSchema = z.enum(['pending', 'passed', 'failed']);

const LEGAL_ENTITY_NAME = plainText(200);
const REGISTRATION_NUMBER = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ./-]{0,63}$/);
const COUNTRY_CODE = z.string().regex(/^[A-Z]{2}$/);
const CITY = plainText(100);

/** One beneficial owner as the applicant enters it (FMS-05). */
export const ApplicationOwnerInputSchema = z.strictObject({
  fullName: plainText(200),
  /** Share of the company in basis points (10000 = 100 %). */
  ownershipBasisPoints: z.number().int().min(1).max(10000),
  /** The owner is the applicant themself. */
  isApplicant: z.boolean().default(false),
});

/** Body of POST /v1/franchise-applications (with an `Idempotency-Key` header). */
export const CreateFranchiseApplicationRequestSchema = z.strictObject({
  legalEntityName: LEGAL_ENTITY_NAME,
  registrationNumber: REGISTRATION_NUMBER.optional(),
  countryCode: COUNTRY_CODE,
  city: CITY.optional(),
  franchiseModel: FranchiseModelSchema,
});

/**
 * Body of PATCH /v1/me/franchise-applications/{applicationId}: the fields to
 * change on a draft. `owners`, when given, replaces the whole list.
 */
export const UpdateFranchiseApplicationRequestSchema = z
  .strictObject({
    legalEntityName: LEGAL_ENTITY_NAME.optional(),
    registrationNumber: REGISTRATION_NUMBER.nullable().optional(),
    countryCode: COUNTRY_CODE.optional(),
    city: CITY.nullable().optional(),
    franchiseModel: FranchiseModelSchema.optional(),
    owners: z.array(ApplicationOwnerInputSchema).max(20).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'nothing to change' });

/** Body of POST /v1/me/franchise-applications/{applicationId}/documents. */
export const AttachApplicationDocumentRequestSchema = z.strictObject({
  kind: ApplicationDocumentKindSchema,
  /** A file the caller uploaded with purpose `franchise.application` and that passed its checks. */
  fileId: UUID,
});

/** Body of POST /v1/franchise-applications/{applicationId}/checks/{checkType}. */
export const RecordDueDiligenceCheckRequestSchema = z.strictObject({
  outcome: z.enum(['passed', 'failed']),
  reasonCode: FranchiseReasonCodeSchema,
  /** Optional evidence: a checked file the reviewer uploaded with purpose `franchise.due_diligence`. */
  evidenceFileId: UUID.optional(),
});

/** Body of POST /v1/franchise-applications/{applicationId}/approve. */
export const ApproveFranchiseApplicationRequestSchema = z.strictObject({
  reasonCode: FranchiseReasonCodeSchema,
  /** The IANA time zone of the new franchise tenant, for example `Asia/Dubai`. */
  timezone: z.string().regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/),
});

/** Body of POST /v1/franchise-applications/{applicationId}/reject. */
export const RejectFranchiseApplicationRequestSchema = z.strictObject({
  reasonCode: FranchiseReasonCodeSchema,
});

/** Path of one application. */
export const FranchiseApplicationParamsSchema = z.strictObject({ applicationId: UUID });

/** Path of one attached document. */
export const ApplicationDocumentParamsSchema = z.strictObject({
  applicationId: UUID,
  documentId: UUID,
});

/** Path of one due-diligence check. */
export const DueDiligenceCheckParamsSchema = z.strictObject({
  applicationId: UUID,
  checkType: DueDiligenceCheckTypeSchema,
});

/** Query of the application lists: a keyset page, optionally one status. */
export const ListFranchiseApplicationsQuerySchema = PageQuerySchema.extend({
  status: FranchiseApplicationStatusSchema.optional(),
});

/** A beneficial owner as returned (the name decrypted for the reader). */
export const ApplicationOwnerSchema = z.strictObject({
  id: UUID,
  fullName: z.string(),
  ownershipBasisPoints: z.number().int(),
  isApplicant: z.boolean(),
});

/** An attached document: its kind and file, never the bytes. */
export const ApplicationDocumentSchema = z.strictObject({
  id: UUID,
  kind: ApplicationDocumentKindSchema,
  fileId: UUID,
  attachedAt: z.iso.datetime(),
});

/** One line of an application list. */
export const FranchiseApplicationSummarySchema = z.strictObject({
  id: UUID,
  status: FranchiseApplicationStatusSchema,
  legalEntityName: z.string(),
  countryCode: z.string(),
  franchiseModel: FranchiseModelSchema,
  submittedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** A page of applications. */
export const FranchiseApplicationPageSchema = pageSchema(FranchiseApplicationSummarySchema);

/** The applicant's own application: what they entered and where it stands. */
export const FranchiseApplicationSchema = z.strictObject({
  id: UUID,
  status: FranchiseApplicationStatusSchema,
  franchiseModel: FranchiseModelSchema,
  legalEntityName: z.string(),
  registrationNumber: z.string().nullable(),
  countryCode: z.string(),
  city: z.string().nullable(),
  owners: z.array(ApplicationOwnerSchema),
  documents: z.array(ApplicationDocumentSchema),
  submittedAt: z.iso.datetime().nullable(),
  decidedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** A due-diligence check as HQ sees it. */
export const DueDiligenceCheckSchema = z.strictObject({
  id: UUID,
  checkType: DueDiligenceCheckTypeSchema,
  status: DueDiligenceCheckStatusSchema,
  openedBy: UUID,
  reviewerPersonId: UUID.nullable(),
  outcomeReasonCode: z.string().nullable(),
  evidenceFileId: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
});

/** An application as HQ reviewers see it: the applicant's view plus the review. */
export const FranchiseApplicationReviewSchema = z.strictObject({
  ...FranchiseApplicationSchema.shape,
  applicantPersonId: UUID,
  proposedType: z.enum(['franchise', 'master_franchise']),
  decidedBy: UUID.nullable(),
  decisionReasonCode: z.string().nullable(),
  /** The franchise tenant made from the approved application (born `approved`). */
  createdTenantId: UUID.nullable(),
  checks: z.array(DueDiligenceCheckSchema),
});

/** Body of POST /v1/franchise-applications. */
export type CreateFranchiseApplicationRequest = z.infer<
  typeof CreateFranchiseApplicationRequestSchema
>;
/** Body of the draft update. */
export type UpdateFranchiseApplicationRequest = z.infer<
  typeof UpdateFranchiseApplicationRequestSchema
>;
/** One owner as returned. */
export type ApplicationOwner = z.infer<typeof ApplicationOwnerSchema>;
/** One owner as entered. */
export type ApplicationOwnerInput = z.infer<typeof ApplicationOwnerInputSchema>;
/** Body of the document attachment. */
export type AttachApplicationDocumentRequest = z.infer<
  typeof AttachApplicationDocumentRequestSchema
>;
/** Body of a check record. */
export type RecordDueDiligenceCheckRequest = z.infer<typeof RecordDueDiligenceCheckRequestSchema>;
/** Body of an approval. */
export type ApproveFranchiseApplicationRequest = z.infer<
  typeof ApproveFranchiseApplicationRequestSchema
>;
/** Body of a rejection. */
export type RejectFranchiseApplicationRequest = z.infer<
  typeof RejectFranchiseApplicationRequestSchema
>;
/** Query of the application lists. */
export type ListFranchiseApplicationsQuery = z.infer<typeof ListFranchiseApplicationsQuerySchema>;
/** The applicant's view of an application. */
export type FranchiseApplication = z.infer<typeof FranchiseApplicationSchema>;
/** HQ's view of an application. */
export type FranchiseApplicationReview = z.infer<typeof FranchiseApplicationReviewSchema>;
/** One line of an application list. */
export type FranchiseApplicationSummary = z.infer<typeof FranchiseApplicationSummarySchema>;
/** A page of applications. */
export type FranchiseApplicationPage = z.infer<typeof FranchiseApplicationPageSchema>;
/** A due-diligence check. */
export type DueDiligenceCheck = z.infer<typeof DueDiligenceCheckSchema>;
/** A franchise model. */
export type FranchiseModel = z.infer<typeof FranchiseModelSchema>;
/** An application status. */
export type FranchiseApplicationStatus = z.infer<typeof FranchiseApplicationStatusSchema>;
/** A document kind. */
export type ApplicationDocumentKind = z.infer<typeof ApplicationDocumentKindSchema>;
/** A due-diligence check type. */
export type DueDiligenceCheckType = z.infer<typeof DueDiligenceCheckTypeSchema>;
