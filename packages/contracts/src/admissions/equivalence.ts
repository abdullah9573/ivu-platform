import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';
import { ApplicationStatusSchema } from './applications.js';
import { EligibilityCheckMethodSchema } from './eligibility.js';

// The equivalence and transfer-credit workflow (Milestone 1 task 56; SRS
// CMS-ADM-06, HEF-02; milestone Decisions 21; data model 2.6; decision log
// 2026-12-24). No AI decides or summarises anything here.
//
// The counsellor of the handling tenant (`admissions.application.review`),
// under `/v1/tenants/{tenantId}/applications/{applicationId}`:
// - GET  .../credit-transfer-requests  the application's requests and their
//   decisions (a foreign-credential finding of task 26 opens one at once).
// - POST .../credit-transfer-requests  ask for transfer credit or
//   prior-learning recognition against one course of the program version.
//
// The HQ equivalence approver (`admissions.equivalence.decide`), under `/v1`:
// - GET  /credit-transfer-requests                 the undecided requests.
// - GET  /credit-transfer-requests/{id}            one request, with the
//   approved mappings that fit it and what the caller may do.
// - POST /credit-transfer-requests/{id}/decision   approve or refuse
//   (step-up; never the requester). Two different approvers approve: the
//   first is recorded, the second completes it; either refuses. Between two
//   credit frameworks only an approved mapping applies (HEF-02).
// - GET  /credit-transfer-requests/{id}/document/download the evidence
//   (audited; while the request is undecided).
//
// Every decision carries a reason code, never free text (data minimisation).

const UUID = z.uuid();

/** What a request asks (CMS-ADM-06). */
export const CreditTransferKindSchema = z.enum([
  'foreign_credential',
  'transfer_credit',
  'prior_learning',
]);

/** A request's state, from its latest decision. */
export const CreditTransferStatusSchema = z.enum([
  'submitted',
  'first_approval',
  'approved',
  'refused',
]);

/** A decision's outcome: a first approval, the completing approval or a refusal. */
export const CreditTransferOutcomeSchema = z.enum(['first_approval', 'approved', 'refused']);

/** Why an approver approves (by kind) or refuses (any kind). */
export const CreditTransferReasonSchema = z.enum([
  // A foreign credential is an equivalent qualification.
  'equivalent_qualification',
  // A transfer: an approved mapping applies, or the approvers assessed it
  // within one credit framework.
  'mapping_applies',
  'assessed_equivalent',
  // Prior learning meets the course's outcomes.
  'learning_outcomes_met',
  // Refusals.
  'not_equivalent',
  'insufficient_evidence',
  'level_not_comparable',
]);

/** The approval reasons of each kind (the database checks the same). */
export const CREDIT_TRANSFER_APPROVAL_REASONS = {
  foreign_credential: ['equivalent_qualification'],
  transfer_credit: ['mapping_applies', 'assessed_equivalent'],
  prior_learning: ['learning_outcomes_met'],
} as const satisfies Record<
  z.infer<typeof CreditTransferKindSchema>,
  readonly z.infer<typeof CreditTransferReasonSchema>[]
>;

/** The refusal reasons, for every kind. */
export const CREDIT_TRANSFER_REFUSAL_REASONS = [
  'not_equivalent',
  'insufficient_evidence',
  'level_not_comparable',
] as const;

/** What the caller may do now; screens show only these. */
export const CreditTransferActionSchema = z.enum(['decide']);

const creditCode = z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/);
// Visible text: no control characters (they hide content in reviews).
const text200 = z
  .string()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex -- the check is for control characters
  .regex(/^[^\u0000-\u001f\u007f\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]*$/);
/**
 * An institution in its one canonical spelling (task 56, push review of PR
 * #109): Unicode NFKC, only single ASCII spaces as whitespace, no
 * default-ignorable (invisible) character, nothing to trim, as the database
 * checks, so one source course has one key.
 */
const institution = text200.refine(
  (value) =>
    value === value.normalize('NFKC') &&
    !/[\t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u2800\ufff9-\ufffb]|\p{Default_Ignorable_Code_Point}/u.test(
      value,
    ) &&
    !value.includes('  ') &&
    value === value.trim(),
  { message: 'one canonical spelling: NFKC, single spaces, nothing to trim' },
);
const sourceCourseCode = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/);

/** One IVU course version a request is for. */
export const CreditTransferCourseSchema = z.strictObject({
  courseVersionId: UUID,
  courseId: UUID,
  code: z.string(),
  title: z.string(),
  creditsX100: z.int().min(0),
  creditType: z.string(),
});

/** One decision (append-only). */
export const CreditTransferDecisionSchema = z.strictObject({
  id: UUID,
  sequenceNo: z.int().min(1).max(2),
  outcome: CreditTransferOutcomeSchema,
  decidedBy: UUID,
  reasonCode: CreditTransferReasonSchema,
  /** The approved mapping an approval rests on, or null. */
  mappingId: UUID.nullable(),
  /** The credit an approved transfer or prior-learning request awards, or null. */
  awardedCreditsX100: z.int().min(0).nullable(),
  awardedCreditType: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

/** One request with its decisions. */
export const CreditTransferRequestSchema = z.strictObject({
  id: UUID,
  applicationId: UUID,
  kind: CreditTransferKindSchema,
  status: CreditTransferStatusSchema,
  /** A foreign credential: the finding it came from and its check. */
  eligibilityCheckId: UUID.nullable(),
  checkCode: z.string().nullable(),
  /** Transfer credit and prior learning: the IVU course asked for. */
  target: CreditTransferCourseSchema.nullable(),
  sourceInstitution: z.string().nullable(),
  sourceCourseCode: z.string().nullable(),
  sourceCourseTitle: z.string().nullable(),
  sourceCreditsX100: z.int().min(1).nullable(),
  sourceCreditType: z.string().nullable(),
  method: EligibilityCheckMethodSchema,
  documentId: UUID.nullable(),
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  decisions: z.array(CreditTransferDecisionSchema),
});

/** The requests of one application, for the counsellor. */
export const CreditTransferListSchema = z.strictObject({
  applicationId: UUID,
  applicationStatus: ApplicationStatusSchema,
  items: z.array(CreditTransferRequestSchema),
});

/** One approved equivalence mapping that fits a transfer. */
export const EquivalenceMappingSchema = z.strictObject({
  id: UUID,
  sourceInstitution: z.string(),
  sourceCourseCode: z.string(),
  sourceCreditType: z.string(),
  frameworkVersionNo: z.int().min(1),
  minSourceCreditsX100: z.int().min(1),
  targetCourseId: UUID,
  validFrom: z.iso.date(),
  validTo: z.iso.date().nullable(),
});

/**
 * Another transfer request of the same application, so the approver can see
 * a near-duplicate of the source course no key catches; a request for the
 * same source course shares its credits (task 56).
 */
export const CreditTransferSiblingSchema = z.strictObject({
  requestId: UUID,
  targetCourseVersionId: UUID,
  status: CreditTransferStatusSchema,
  /** The approved mapping of its first approval, or null. */
  mappingId: UUID.nullable(),
  sourceInstitution: z.string(),
  sourceCourseCode: z.string(),
  sourceCreditsX100: z.int().min(1),
  sourceCreditType: z.string(),
  /** True when the database counts it as the same source course (its credits are shared). */
  sameSourceCourse: z.boolean(),
});

/** One request as the HQ approver reads it. */
export const CreditTransferCaseSchema = z.strictObject({
  request: CreditTransferRequestSchema,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  applicationStatus: ApplicationStatusSchema,
  /** The approved mappings in force that fit a transfer (empty for other kinds). */
  matchingMappings: z.array(EquivalenceMappingSchema),
  /** The application's other transfer requests (at most 20). */
  siblingRequests: z.array(CreditTransferSiblingSchema),
  allowedActions: z.array(CreditTransferActionSchema),
});

/** One undecided request in the HQ queue. */
export const CreditTransferSummarySchema = z.strictObject({
  requestId: UUID,
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  kind: CreditTransferKindSchema,
  status: CreditTransferStatusSchema,
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  /** The approver who approved first, while a second approval is awaited; else null. */
  firstApprovedBy: UUID.nullable(),
});

/** A page of the HQ queue, oldest request first. */
export const CreditTransferPageSchema = pageSchema(CreditTransferSummarySchema);

/** Query of the HQ queue. */
export const ListCreditTransfersQuerySchema = PageQuerySchema;

/** Path of one request (HQ). */
export const CreditTransferParamsSchema = z.strictObject({ requestId: UUID });

/**
 * Body of POST .../credit-transfer-requests (the counsellor). Transfer
 * credit names the other institution's course and its credits; prior
 * learning names only where the learning took place (an institution or an
 * employer, never a person).
 */
export const CreateCreditTransferRequestSchema = z
  .strictObject({
    kind: z.enum(['transfer_credit', 'prior_learning']),
    targetCourseVersionId: UUID,
    sourceInstitution: institution,
    sourceCourseCode: sourceCourseCode.nullable().default(null),
    sourceCourseTitle: text200.nullable().default(null),
    sourceCreditsX100: z.int().min(1).max(100_000).nullable().default(null),
    sourceCreditType: creditCode.nullable().default(null),
    method: EligibilityCheckMethodSchema,
    /** One of the application's academic documents, exactly when the method is `document`. */
    documentId: UUID.nullable().default(null),
  })
  .refine((body) => (body.method === 'document') === (body.documentId !== null), {
    message: 'a document request names the document; the alternatives name none',
    path: ['documentId'],
  })
  .refine(
    (body) =>
      body.kind === 'transfer_credit'
        ? body.sourceCourseCode !== null &&
          body.sourceCreditsX100 !== null &&
          body.sourceCreditType !== null
        : body.sourceCourseCode === null &&
          body.sourceCourseTitle === null &&
          body.sourceCreditsX100 === null &&
          body.sourceCreditType === null,
    {
      message: 'transfer credit names the course and its credits; prior learning names neither',
      path: ['kind'],
    },
  );

/** Body of POST /v1/credit-transfer-requests/{id}/decision. */
export const DecideCreditTransferRequestSchema = z
  .strictObject({
    decision: z.enum(['approve', 'refuse']),
    reasonCode: CreditTransferReasonSchema,
    /** The approved mapping, exactly for a `mapping_applies` approval. */
    mappingId: UUID.nullable().default(null),
  })
  .refine(
    (body) =>
      body.decision === 'approve' ||
      (CREDIT_TRANSFER_REFUSAL_REASONS as readonly string[]).includes(body.reasonCode),
    { message: 'not a refusal reason', path: ['reasonCode'] },
  )
  .refine((body) => (body.reasonCode === 'mapping_applies') === (body.mappingId !== null), {
    message: 'a mapped approval names its mapping; no other decision names one',
    path: ['mappingId'],
  });

/** A request kind. */
export type CreditTransferKind = z.infer<typeof CreditTransferKindSchema>;
/** A request's state. */
export type CreditTransferStatus = z.infer<typeof CreditTransferStatusSchema>;
/** A decision outcome. */
export type CreditTransferOutcome = z.infer<typeof CreditTransferOutcomeSchema>;
/** A decision reason. */
export type CreditTransferReason = z.infer<typeof CreditTransferReasonSchema>;
/** A request action. */
export type CreditTransferAction = z.infer<typeof CreditTransferActionSchema>;
/** One IVU course version a request is for. */
export type CreditTransferCourse = z.infer<typeof CreditTransferCourseSchema>;
/** One decision. */
export type CreditTransferDecision = z.infer<typeof CreditTransferDecisionSchema>;
/** One request. */
export type CreditTransferRequest = z.infer<typeof CreditTransferRequestSchema>;
/** The requests of one application. */
export type CreditTransferList = z.infer<typeof CreditTransferListSchema>;
/** One approved mapping. */
export type EquivalenceMapping = z.infer<typeof EquivalenceMappingSchema>;
/** Another request for the same source course. */
export type CreditTransferSibling = z.infer<typeof CreditTransferSiblingSchema>;
/** One request for the HQ approver. */
export type CreditTransferCase = z.infer<typeof CreditTransferCaseSchema>;
/** One undecided request in the HQ queue. */
export type CreditTransferSummary = z.infer<typeof CreditTransferSummarySchema>;
/** A page of the HQ queue. */
export type CreditTransferPage = z.infer<typeof CreditTransferPageSchema>;
/** Body of POST .../credit-transfer-requests. */
export type CreateCreditTransferRequest = z.infer<typeof CreateCreditTransferRequestSchema>;
/** Body of POST /v1/credit-transfer-requests/{id}/decision. */
export type DecideCreditTransferRequest = z.infer<typeof DecideCreditTransferRequestSchema>;
