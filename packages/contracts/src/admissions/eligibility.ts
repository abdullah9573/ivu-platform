import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';
import { ApplicationStatusSchema } from './applications.js';

// Eligibility decisions (Milestone 1 task 26; SRS CMS-ADM-02, CMS-ADM-03,
// CMS-ADM-06, OPS-03; milestone Q-16, Decisions 17, 21, 51; data model 2.6;
// decision log 2026-12-24). No AI decides or summarises in this milestone.
//
// The counsellor of the handling tenant (`admissions.application.review`),
// under `/v1/tenants/{tenantId}/applications/{applicationId}`:
// - GET  .../eligibility                   the rule in force, the findings,
//   the decisions, the identity confirmations and what the caller may do.
// - POST .../eligibility/checks            one finding for one check of the
//   rule: from an uploaded document of the check's evidence kind, or the
//   accessible alternative (video call, post). The latest finding per check
//   counts until the rule decides.
// - POST .../eligibility/evaluate          the rule decides from the findings
//   (the database computes it; nobody sends an outcome). A foreign credential
//   answers 409 `admissions.equivalence_required` (task 56).
// - POST .../eligibility/exception-request after the rule's not_eligible.
// - GET  .../documents/{documentId}/download academic evidence (audited).
//
// The HQ admissions officer, under `/v1`:
// - GET  /eligibility-exceptions           the open exception requests.
// - GET  /applications/{id}/eligibility    the same view as above.
// - POST /applications/{id}/eligibility/exception-decision approve or refuse
//   (step-up; never the requester). An approval needs two different
//   officers: the first is recorded, the second completes it; a refusal by
//   either ends it (owner decision 2026-12-24).
// - POST /applications/{id}/identity-confirmations the identity check, with
//   its method (Decisions 51; `admissions.identity.confirm`).
// - GET  /applications/{id}/documents/{documentId}/download (audited; an
//   identity document only with `admissions.identity.confirm`).
//
// Every decision carries a reason code; the requests carry no free text,
// so no personal data travels in a reason (data minimisation, SEC-08).

const UUID = z.uuid();

/** What the counsellor found for one check (CMS-ADM-02/03, CMS-ADM-06). */
export const EligibilityFindingSchema = z.enum([
  'met',
  'not_met',
  'borderline',
  'foreign_credential',
]);

/** How a check was verified: an upload, or the accessible alternative (CMS-ADM-02). */
export const EligibilityCheckMethodSchema = z.enum(['document', 'video_call', 'post']);

/**
 * A decision's outcome (data model 2.6); a refused exception is a person's
 * `not_eligible`. An approval needs two different HQ officers: the first is
 * `exception_first_approval`, the second completes it as
 * `exception_approved` (owner decision 2026-12-24). `appeal_upheld`: an HQ
 * admissions officer upheld the appeal of a rejection that rested on
 * `not_eligible` (task 27, Q-16, Decisions 50).
 */
export const EligibilityOutcomeSchema = z.enum([
  'eligible',
  'not_eligible',
  'exception_requested',
  'exception_first_approval',
  'exception_approved',
  'appeal_upheld',
]);

/** The rule's reasons, and the reasons a person may give. */
export const EligibilityReasonCodeSchema = z.enum([
  // The rule.
  'all_checks_met',
  'checks_not_met',
  'checks_borderline',
  // The counsellor's exception request.
  'borderline_result',
  'equivalent_experience',
  'alternative_evidence',
  'other_circumstances',
  // The HQ officer's approval (also equivalent_experience, alternative_evidence).
  'meets_program_intent',
  // The HQ officer's refusal.
  'does_not_meet_criteria',
  'insufficient_evidence',
  // An upheld appeal of the rejection (task 27).
  'appeal_upheld',
]);

/** Why the counsellor asks HQ for an exception. */
export const ExceptionRequestReasonSchema = z.enum([
  'borderline_result',
  'equivalent_experience',
  'alternative_evidence',
  'other_circumstances',
]);

/** How an identity was confirmed (Decisions 51). */
export const IdentityConfirmationMethodSchema = z.enum([
  'document_check',
  'video_call',
  'in_person',
]);

/** Why an identity could not be confirmed. */
export const IdentityNotConfirmedReasonSchema = z.enum([
  'document_mismatch',
  'document_unreadable',
  'applicant_unavailable',
  'other_concern',
]);

/** What still stands between the application and an offer (task 27 refuses an offer while any is left). */
export const OfferBlockerSchema = z.enum(['eligibility_not_positive', 'identity_not_confirmed']);

/** What the caller may do now; screens show only these. */
export const EligibilityActionSchema = z.enum([
  'record_check',
  'evaluate',
  'request_exception',
  'decide_exception',
  'confirm_identity',
]);

/** One check of a rule version. */
export const EligibilityRuleCheckSchema = z.strictObject({
  code: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  kind: z.enum(['academic', 'language', 'experience', 'other']),
  evidence: z.enum(['transcript', 'english_test', 'other']),
});

/** The approved rule version in force for the application's program version. */
export const EligibilityRuleSchema = z.strictObject({
  id: UUID,
  versionNo: z.int().min(1),
  effectiveFrom: z.iso.date(),
  checks: z.array(EligibilityRuleCheckSchema),
});

/** One finding (append-only). */
export const EligibilityCheckSchema = z.strictObject({
  id: UUID,
  ruleVersionId: UUID,
  checkCode: z.string(),
  finding: EligibilityFindingSchema,
  method: EligibilityCheckMethodSchema,
  documentId: UUID.nullable(),
  recordedBy: UUID,
  recordedAt: z.iso.datetime(),
});

/** One decision (append-only). */
export const EligibilityDecisionSchema = z.strictObject({
  id: UUID,
  sequenceNo: z.int().min(1),
  ruleVersionId: UUID,
  outcome: EligibilityOutcomeSchema,
  decidedByKind: z.enum(['rule', 'person']),
  /** The person who ran the rule or decided. */
  decidedBy: UUID,
  reasonCode: EligibilityReasonCodeSchema,
  /** The program authorization the enrollment gate allowed, for a positive decision. */
  programAuthorizationId: UUID.nullable(),
  createdAt: z.iso.datetime(),
});

/** One identity confirmation (append-only); the latest counts. */
export const IdentityConfirmationSchema = z.strictObject({
  id: UUID,
  method: IdentityConfirmationMethodSchema,
  result: z.enum(['confirmed', 'not_confirmed']),
  reasonCode: IdentityNotConfirmedReasonSchema.nullable(),
  documentId: UUID.nullable(),
  confirmedBy: UUID,
  createdAt: z.iso.datetime(),
});

/** The eligibility of one application. */
export const EligibilityViewSchema = z.strictObject({
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  applicationStatus: ApplicationStatusSchema,
  /** Null when the program version has no rule in force (nothing can be decided). */
  rule: EligibilityRuleSchema.nullable(),
  /** The latest decision's outcome, or `pending` before the rule has decided. */
  outcome: z.union([EligibilityOutcomeSchema, z.literal('pending')]),
  checks: z.array(EligibilityCheckSchema),
  decisions: z.array(EligibilityDecisionSchema),
  identityConfirmations: z.array(IdentityConfirmationSchema),
  offerBlockers: z.array(OfferBlockerSchema),
  allowedActions: z.array(EligibilityActionSchema),
});

/** Body of POST .../eligibility/checks. */
export const RecordEligibilityCheckRequestSchema = z
  .strictObject({
    checkCode: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    finding: EligibilityFindingSchema,
    method: EligibilityCheckMethodSchema,
    /** One of the application's documents, exactly when the method is `document`. */
    documentId: UUID.nullable().default(null),
  })
  .refine((body) => (body.method === 'document') === (body.documentId !== null), {
    message: 'a document finding names the document; the alternatives name none',
    path: ['documentId'],
  });

/** Body of POST .../eligibility/evaluate (the rule takes nothing from the caller). */
export const EvaluateEligibilityRequestSchema = z.strictObject({});

/** Body of POST .../eligibility/exception-request. */
export const RequestEligibilityExceptionRequestSchema = z.strictObject({
  reasonCode: ExceptionRequestReasonSchema,
});

const APPROVAL_REASONS = [
  'meets_program_intent',
  'equivalent_experience',
  'alternative_evidence',
] as const;
const REFUSAL_REASONS = ['does_not_meet_criteria', 'insufficient_evidence'] as const;

/** Body of POST /v1/applications/{id}/eligibility/exception-decision. */
export const DecideEligibilityExceptionRequestSchema = z
  .strictObject({
    decision: z.enum(['approve', 'refuse']),
    reasonCode: z.enum([...APPROVAL_REASONS, ...REFUSAL_REASONS]),
  })
  .refine(
    (body) =>
      (body.decision === 'approve'
        ? (APPROVAL_REASONS as readonly string[])
        : (REFUSAL_REASONS as readonly string[])
      ).includes(body.reasonCode),
    { message: 'not a reason for this decision', path: ['reasonCode'] },
  );

/** Body of POST /v1/applications/{id}/identity-confirmations. */
export const ConfirmIdentityRequestSchema = z
  .strictObject({
    method: IdentityConfirmationMethodSchema,
    result: z.enum(['confirmed', 'not_confirmed']),
    /** Why, exactly when the identity was not confirmed. */
    reasonCode: IdentityNotConfirmedReasonSchema.nullable().default(null),
    /** The application's identity document, exactly for a document check. */
    documentId: UUID.nullable().default(null),
  })
  .refine((body) => (body.method === 'document_check') === (body.documentId !== null), {
    message: 'a document check names the identity document; the others name none',
    path: ['documentId'],
  })
  .refine((body) => (body.result === 'not_confirmed') === (body.reasonCode !== null), {
    message: 'a negative result gives its reason, a positive one none',
    path: ['reasonCode'],
  });

/** One open exception request in the HQ queue. */
export const EligibilityExceptionSummarySchema = z.strictObject({
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  programVersionId: UUID,
  ruleVersionId: UUID,
  /** What the rule said before the request. */
  ruleReasonCode: EligibilityReasonCodeSchema,
  requestReasonCode: ExceptionRequestReasonSchema,
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  /** The officer who approved first, while a second approval is awaited; else null. */
  firstApprovedBy: UUID.nullable(),
});

/** A page of the HQ queue, oldest request first. */
export const EligibilityExceptionPageSchema = pageSchema(EligibilityExceptionSummarySchema);

/** Query of the HQ queue. */
export const ListEligibilityExceptionsQuerySchema = PageQuerySchema;

/** Path of one document of a tenant's application. */
export const TenantApplicationDocumentParamsSchema = z.strictObject({
  tenantId: UUID,
  applicationId: UUID,
  documentId: UUID,
});

/** A check finding. */
export type EligibilityFinding = z.infer<typeof EligibilityFindingSchema>;
/** A check method. */
export type EligibilityCheckMethod = z.infer<typeof EligibilityCheckMethodSchema>;
/** A decision outcome. */
export type EligibilityOutcome = z.infer<typeof EligibilityOutcomeSchema>;
/** A decision reason. */
export type EligibilityReasonCode = z.infer<typeof EligibilityReasonCodeSchema>;
/** An exception request reason. */
export type ExceptionRequestReason = z.infer<typeof ExceptionRequestReasonSchema>;
/** An identity confirmation method. */
export type IdentityConfirmationMethod = z.infer<typeof IdentityConfirmationMethodSchema>;
/** Why an identity was not confirmed. */
export type IdentityNotConfirmedReason = z.infer<typeof IdentityNotConfirmedReasonSchema>;
/** An offer blocker. */
export type OfferBlocker = z.infer<typeof OfferBlockerSchema>;
/** An eligibility action. */
export type EligibilityAction = z.infer<typeof EligibilityActionSchema>;
/** One check of a rule version. */
export type EligibilityRuleCheck = z.infer<typeof EligibilityRuleCheckSchema>;
/** The rule in force. */
export type EligibilityRule = z.infer<typeof EligibilityRuleSchema>;
/** One finding. */
export type EligibilityCheck = z.infer<typeof EligibilityCheckSchema>;
/** One decision. */
export type EligibilityDecision = z.infer<typeof EligibilityDecisionSchema>;
/** One identity confirmation. */
export type IdentityConfirmation = z.infer<typeof IdentityConfirmationSchema>;
/** The eligibility of one application. */
export type EligibilityView = z.infer<typeof EligibilityViewSchema>;
/** Body of POST .../eligibility/checks. */
export type RecordEligibilityCheckRequest = z.infer<typeof RecordEligibilityCheckRequestSchema>;
/** Body of POST .../eligibility/exception-request. */
export type RequestEligibilityExceptionRequest = z.infer<
  typeof RequestEligibilityExceptionRequestSchema
>;
/** Body of POST /v1/applications/{id}/eligibility/exception-decision. */
export type DecideEligibilityExceptionRequest = z.infer<
  typeof DecideEligibilityExceptionRequestSchema
>;
/** Body of POST /v1/applications/{id}/identity-confirmations. */
export type ConfirmIdentityRequest = z.infer<typeof ConfirmIdentityRequestSchema>;
/** One open exception request. */
export type EligibilityExceptionSummary = z.infer<typeof EligibilityExceptionSummarySchema>;
/** A page of the HQ queue. */
export type EligibilityExceptionPage = z.infer<typeof EligibilityExceptionPageSchema>;
/** Query of the HQ queue. */
export type ListEligibilityExceptionsQuery = z.infer<typeof ListEligibilityExceptionsQuerySchema>;
