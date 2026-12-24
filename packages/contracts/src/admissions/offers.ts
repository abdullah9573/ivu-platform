import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';
import { ApplicationStatusSchema } from './applications.js';
import { OfferBlockerSchema } from './eligibility.js';

// Offers, waitlisting, rejections and decision appeals (Milestone 1 task 27;
// SRS CMS-ADM-04; milestone Q-16, Decisions 17, 50, 51; data model 2.6;
// decision log 2026-12-24).
//
// The counsellor of the handling tenant (`admissions.application.review`),
// under `/v1/tenants/{tenantId}/applications/{applicationId}`:
// - GET  .../offers                           the decisions, offers with their
//   conditions, appeals and what the caller may do now.
// - POST .../decisions                        start the review (no reason: it
//   follows from where the application stands), waitlist or reject, with a
//   reason code. Only staff waitlist (Decisions 17).
// - POST .../offers                           issue an offer: only while
//   `offerBlockers` is empty (eligible and identity confirmed, Decisions
//   51) and the enrollment gate allows it; conditions make it conditional.
// - POST .../offers/{offerId}/withdrawal      withdraw an issued offer, with a
//   reason code; an accepted one only for a failed condition
//   (`conditions_cannot_be_met`, the application is then rejected).
// - POST .../offers/{offerId}/conditions/{conditionId}/decision  a condition
//   met or failed, from a document or by video call or post.
//
// The signed-in applicant, under `/v1/me/applications/{applicationId}`:
// - GET  .../offers                           the same, without staff details.
// - POST .../offers/{offerId}/response        accept (the gate runs again) or
//   decline (final: the application ends as `declined`, Decisions 50). The
//   same idempotency key answers the first result again.
// - POST .../appeals                          appeal a rejection once, within
//   30 days, with a grounds code.
//
// The HQ admissions officer (`admissions.appeal.decide`):
// - GET  /v1/decision-appeals                 the open appeals, oldest first.
// - GET  /v1/applications/{applicationId}/offers  the case.
// - POST /v1/decision-appeals/{appealId}/decision  uphold or dismiss (step-up;
//   never someone who took an earlier decision on the application). An
//   appeal of a `not_eligible` rejection is upheld by two different
//   officers (the first is recorded as `first_upheld`).
//
// Offer condition waivers (Milestone 1 task 27b; Decisions 55; owner
// decision 2026-12-24): an HQ exception that sets a pending condition of a
// live offer aside, decided as an eligibility exception is.
// - POST /v1/tenants/{tenantId}/applications/{applicationId}/offers/{offerId}/conditions/{conditionId}/waiver-requests
//   the counsellor of the handling tenant requests a waiver with a reason
//   code (never approves one).
// - GET  /v1/condition-waivers                the HQ queue of open waivers,
//   oldest first (`admissions.eligibility_exception.decide`).
// - POST /v1/condition-waivers/{waiverId}/decision  approve or refuse
//   (step-up): the first approval is recorded (`first_approved`), a second,
//   different officer completes it; never the requester or the applicant.
//   An approved waiver finds the condition `waived`, which counts as met
//   (the student record follows, task 28).
// The staff views list the waivers (`conditionWaivers`); the applicant sees
// only the waived condition.
//
// Every reason is a code, never free text (data minimisation, as task 26).

const UUID = z.uuid();

/** A staff decision's target status. */
export const ApplicationDecisionStatusSchema = z.enum(['under_review', 'waitlisted', 'rejected']);

/** Why an application is on the waiting list. */
export const WaitlistReasonSchema = z.enum([
  'cohort_full',
  'awaiting_capacity',
  'late_application',
]);

/** Why an application was rejected; `not_eligible` and `identity_not_confirmed` must match the record. */
export const RejectionReasonSchema = z.enum([
  'not_eligible',
  'identity_not_confirmed',
  'cohort_full',
  'incomplete_evidence',
  'offer_not_taken_up',
]);

/** Why the review (re)started: set by the server. */
export const ReviewReasonSchema = z.enum([
  'review_started',
  'removed_from_waitlist',
  'offer_ended',
  'appeal_upheld',
]);

/**
 * The rejection the server records when an accepted offer is withdrawn for
 * a failed condition (never chosen in a request).
 */
export const ConditionsNotMetReasonSchema = z.literal('conditions_not_met');

/** Every decision reason. */
export const ApplicationDecisionReasonSchema = z.union([
  ReviewReasonSchema,
  WaitlistReasonSchema,
  RejectionReasonSchema,
  ConditionsNotMetReasonSchema,
]);

/** The conditions a counsellor may set on an offer. */
export const CounsellorConditionCodeSchema = z.enum([
  'final_transcript',
  'english_test_result',
  'qualification_completion',
  'original_documents',
]);

/**
 * What must be shown or done for a conditional offer: the counsellor's
 * codes, and `deposit`, added by the server when the intake asks for a
 * deposit (Milestone 2 task 5, Q-8); a deposit is met only by its payment
 * through hosted checkout (method `payment`) or an approved HQ waiver, and
 * fails unpaid 30 days after the offer was accepted (method `unpaid`).
 */
export const OfferConditionCodeSchema = z.enum([
  ...CounsellorConditionCodeSchema.options,
  'deposit',
]);

/** Why the counsellor withdrew an offer. */
export const OfferWithdrawalReasonSchema = z.enum([
  'issued_in_error',
  'conditions_cannot_be_met',
  'programme_cancelled',
  'applicant_request',
]);

/** An offer's status (data model 2.6). */
export const OfferStatusSchema = z.enum(['issued', 'accepted', 'declined', 'expired', 'withdrawn']);

/** The applicant's grounds for an appeal. */
export const AppealGroundsSchema = z.enum([
  'decision_error',
  'new_evidence',
  'procedure_not_followed',
  'personal_circumstances',
]);

const UPHOLD_REASONS = [
  'decision_error_found',
  'new_evidence_accepted',
  'procedure_not_followed',
] as const;
const DISMISS_REASONS = ['decision_stands', 'grounds_not_shown'] as const;

/** Why an appeal was upheld or dismissed. */
export const AppealOutcomeReasonSchema = z.enum([...UPHOLD_REASONS, ...DISMISS_REASONS]);

/** What the staff caller may do now; screens show only these. */
export const OfferStaffActionSchema = z.enum([
  'start_review',
  'waitlist',
  'reject',
  'issue_offer',
  'withdraw_offer',
  'decide_condition',
  'decide_appeal',
  'request_condition_waiver',
  'decide_condition_waiver',
]);

/** What the applicant may do now; never `waitlist` (Decisions 17). */
export const OfferApplicantActionSchema = z.enum(['accept_offer', 'decline_offer', 'appeal']);

/** One staff decision on the application (append-only). */
export const ApplicationDecisionSchema = z.strictObject({
  id: UUID,
  fromStatus: ApplicationStatusSchema,
  toStatus: ApplicationDecisionStatusSchema,
  reasonCode: ApplicationDecisionReasonSchema,
  createdAt: z.iso.datetime(),
});

/**
 * One condition of an offer. `waived`: an approved HQ waiver set it aside
 * (method `waiver`, task 27b); it counts as met.
 */
export const OfferConditionSchema = z.strictObject({
  id: UUID,
  code: OfferConditionCodeSchema,
  status: z.enum(['pending', 'met', 'failed', 'waived']),
  method: z
    .enum(['document', 'video_call', 'post', 'waiver', 'payment', 'unpaid'])
    .nullable(),
  documentId: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
});

/** One offer. */
export const OfferSchema = z.strictObject({
  id: UUID,
  kind: z.enum(['conditional', 'unconditional']),
  status: OfferStatusSchema,
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  withdrawalReasonCode: OfferWithdrawalReasonSchema.nullable(),
  conditions: z.array(OfferConditionSchema),
});

/** One appeal of a rejection, as the applicant reads it (a first approval is still `submitted`). */
export const DecisionAppealSchema = z.strictObject({
  id: UUID,
  /** The rejection appealed. */
  decisionId: UUID,
  groundsCode: AppealGroundsSchema,
  status: z.enum(['submitted', 'upheld', 'dismissed']),
  filedAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  outcomeReasonCode: AppealOutcomeReasonSchema.nullable(),
});

/** A staff decision with who took it. */
export const StaffApplicationDecisionSchema = ApplicationDecisionSchema.extend({
  decidedBy: UUID,
  actingTenantId: UUID,
});

/** An offer with who issued and answered it and the gate's authorizations. */
export const StaffOfferSchema = OfferSchema.extend({
  issuedBy: UUID,
  decidedBy: UUID.nullable(),
  programAuthorizationId: UUID,
  acceptedAuthorizationId: UUID.nullable(),
  conditions: z.array(OfferConditionSchema.extend({ decidedBy: UUID.nullable() })),
});

/**
 * An appeal with who decided it. `first_upheld`: the first of two officers
 * upheld an eligibility appeal; a second, different one completes it
 * (owner decision 2026-12-24).
 */
export const StaffDecisionAppealSchema = DecisionAppealSchema.extend({
  status: z.enum(['submitted', 'first_upheld', 'upheld', 'dismissed']),
  firstUpheldBy: UUID.nullable(),
  decidedBy: UUID.nullable(),
});

/** Why the counsellor asks HQ to waive a condition (task 27b). */
export const ConditionWaiverRequestReasonSchema = z.enum([
  'equivalent_evidence_held',
  'condition_not_applicable',
  'issued_in_error',
  'exceptional_circumstances',
]);

const WAIVER_APPROVE_REASONS = [
  'equivalent_evidence_accepted',
  'condition_not_required',
  'exceptional_circumstances_accepted',
] as const;
const WAIVER_REFUSE_REASONS = ['condition_required', 'insufficient_evidence'] as const;

/** Why an HQ officer approved or refused a waiver. */
export const ConditionWaiverDecisionReasonSchema = z.enum([
  ...WAIVER_APPROVE_REASONS,
  ...WAIVER_REFUSE_REASONS,
]);

/**
 * Where a waiver stands. `first_approved`: the first of two HQ officers
 * approved; a second, different one completes it. `lapsed`: still open, but
 * its condition was decided otherwise or its offer ended, so nobody can
 * decide it any more.
 */
export const ConditionWaiverStatusSchema = z.enum([
  'requested',
  'first_approved',
  'approved',
  'refused',
  'lapsed',
]);

/** One condition waiver with who took each step (staff only). */
export const StaffConditionWaiverSchema = z.strictObject({
  id: UUID,
  offerId: UUID,
  conditionId: UUID,
  conditionCode: OfferConditionCodeSchema,
  status: ConditionWaiverStatusSchema,
  requestReasonCode: ConditionWaiverRequestReasonSchema,
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  firstApprovedBy: UUID.nullable(),
  firstApprovalReasonCode: ConditionWaiverDecisionReasonSchema.nullable(),
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  outcomeReasonCode: ConditionWaiverDecisionReasonSchema.nullable(),
  /** The enrollment gate's authorization kept with the approval. */
  programAuthorizationId: UUID.nullable(),
});

/** The offers view of one application for the counsellor or the HQ officer. */
export const StaffOffersViewSchema = z.strictObject({
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  applicationStatus: ApplicationStatusSchema,
  offerBlockers: z.array(OfferBlockerSchema),
  decisions: z.array(StaffApplicationDecisionSchema),
  offers: z.array(StaffOfferSchema),
  appeals: z.array(StaffDecisionAppealSchema),
  conditionWaivers: z.array(StaffConditionWaiverSchema),
  allowedActions: z.array(OfferStaffActionSchema),
});

/** The offers view of the applicant's own application. */
export const ApplicantOffersViewSchema = z.strictObject({
  applicationId: UUID,
  applicationNumber: z.string(),
  applicationStatus: ApplicationStatusSchema,
  decisions: z.array(ApplicationDecisionSchema),
  offers: z.array(OfferSchema),
  appeals: z.array(DecisionAppealSchema),
  /** Until when a rejection may be appealed; null when it cannot. */
  appealOpenUntil: z.iso.datetime().nullable(),
  allowedActions: z.array(OfferApplicantActionSchema),
});

/**
 * Body of POST .../decisions: the review takes no reason (the server sets it
 * from where the application stands); a waitlisting or a rejection names one
 * of its own reasons.
 */
export const DecideApplicationRequestSchema = z
  .strictObject({
    toStatus: ApplicationDecisionStatusSchema,
    reasonCode: z.union([WaitlistReasonSchema, RejectionReasonSchema]).nullable().default(null),
  })
  .refine(
    (body) =>
      body.toStatus === 'under_review'
        ? body.reasonCode === null
        : body.reasonCode !== null &&
          (body.toStatus === 'waitlisted'
            ? WaitlistReasonSchema.safeParse(body.reasonCode).success
            : RejectionReasonSchema.safeParse(body.reasonCode).success),
    { message: 'not a reason for this decision', path: ['reasonCode'] },
  );

/** Body of POST .../offers. */
export const IssueOfferRequestSchema = z.strictObject({
  /** Days the applicant has to answer, 7 to 60. */
  responseDays: z.int().min(7).max(60),
  /** None for an unconditional offer. */
  conditions: z
    .array(CounsellorConditionCodeSchema)
    .max(4)
    .refine((codes) => new Set(codes).size === codes.length, { message: 'each condition once' })
    .default([]),
});

/** Body of POST .../offers/{offerId}/withdrawal. */
export const WithdrawOfferRequestSchema = z.strictObject({
  reasonCode: OfferWithdrawalReasonSchema,
});

/** Body of POST .../conditions/{conditionId}/decision. */
export const DecideOfferConditionRequestSchema = z
  .strictObject({
    status: z.enum(['met', 'failed']),
    method: z.enum(['document', 'video_call', 'post']),
    /** One of the application's academic documents, exactly when the method is `document`. */
    documentId: UUID.nullable().default(null),
  })
  .refine((body) => (body.method === 'document') === (body.documentId !== null), {
    message: 'a document decision names the document; the alternatives name none',
    path: ['documentId'],
  });

/** Body of POST /v1/me/applications/{id}/offers/{offerId}/response. */
export const RespondToOfferRequestSchema = z.strictObject({
  response: z.enum(['accept', 'decline']),
});

/** Body of POST /v1/me/applications/{id}/appeals. */
export const FileAppealRequestSchema = z.strictObject({
  groundsCode: AppealGroundsSchema,
});

/** Body of POST /v1/decision-appeals/{appealId}/decision. */
export const DecideAppealRequestSchema = z
  .strictObject({
    decision: z.enum(['uphold', 'dismiss']),
    reasonCode: AppealOutcomeReasonSchema,
  })
  .refine(
    (body) =>
      (body.decision === 'uphold'
        ? (UPHOLD_REASONS as readonly string[])
        : (DISMISS_REASONS as readonly string[])
      ).includes(body.reasonCode),
    { message: 'not a reason for this decision', path: ['reasonCode'] },
  );

/** Path of one offer of a tenant's application. */
export const TenantOfferParamsSchema = z.strictObject({
  tenantId: UUID,
  applicationId: UUID,
  offerId: UUID,
});

/** Path of one condition of a tenant's application's offer. */
export const TenantOfferConditionParamsSchema = z.strictObject({
  tenantId: UUID,
  applicationId: UUID,
  offerId: UUID,
  conditionId: UUID,
});

/** Body of POST .../conditions/{conditionId}/waiver-requests. */
export const RequestConditionWaiverRequestSchema = z.strictObject({
  reasonCode: ConditionWaiverRequestReasonSchema,
});

/** Body of POST /v1/condition-waivers/{waiverId}/decision. */
export const DecideConditionWaiverRequestSchema = z
  .strictObject({
    decision: z.enum(['approve', 'refuse']),
    reasonCode: ConditionWaiverDecisionReasonSchema,
  })
  .refine(
    (body) =>
      (body.decision === 'approve'
        ? (WAIVER_APPROVE_REASONS as readonly string[])
        : (WAIVER_REFUSE_REASONS as readonly string[])
      ).includes(body.reasonCode),
    { message: 'not a reason for this decision', path: ['reasonCode'] },
  );

/** Path of one condition waiver (HQ). */
export const ConditionWaiverParamsSchema = z.strictObject({ waiverId: UUID });

/** One open waiver in the HQ queue. */
export const ConditionWaiverSummarySchema = z.strictObject({
  waiverId: UUID,
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  offerId: UUID,
  conditionId: UUID,
  conditionCode: OfferConditionCodeSchema,
  requestReasonCode: ConditionWaiverRequestReasonSchema,
  requestedAt: z.iso.datetime(),
  requestedBy: UUID,
  /** The officer who approved first, while a second approval is awaited; else null. */
  firstApprovedBy: UUID.nullable(),
});

/** A page of the HQ waiver queue, oldest first. */
export const ConditionWaiverPageSchema = pageSchema(ConditionWaiverSummarySchema);

/** Query of the HQ waiver queue. */
export const ListConditionWaiversQuerySchema = PageQuerySchema;

/** Path of one offer of the applicant's application. */
export const OwnOfferParamsSchema = z.strictObject({
  applicationId: UUID,
  offerId: UUID,
});

/** Path of one appeal (HQ). */
export const DecisionAppealParamsSchema = z.strictObject({ appealId: UUID });

/** One open appeal in the HQ queue. */
export const DecisionAppealSummarySchema = z.strictObject({
  appealId: UUID,
  applicationId: UUID,
  applicationNumber: z.string(),
  handlingTenantId: UUID,
  rejectionReasonCode: z.union([RejectionReasonSchema, ConditionsNotMetReasonSchema]),
  groundsCode: AppealGroundsSchema,
  filedAt: z.iso.datetime(),
  /** The officer who upheld first, while a second approval is awaited; else null. */
  firstUpheldBy: UUID.nullable(),
});

/** A page of the HQ appeal queue, oldest first. */
export const DecisionAppealPageSchema = pageSchema(DecisionAppealSummarySchema);

/** Query of the HQ appeal queue. */
export const ListDecisionAppealsQuerySchema = PageQuerySchema;

/** A staff decision's target status. */
export type ApplicationDecisionStatus = z.infer<typeof ApplicationDecisionStatusSchema>;
/** Why an application is on the waiting list. */
export type WaitlistReason = z.infer<typeof WaitlistReasonSchema>;
/** Why an application was rejected. */
export type RejectionReason = z.infer<typeof RejectionReasonSchema>;
/** The server's rejection after a failed condition. */
export type ConditionsNotMetReason = z.infer<typeof ConditionsNotMetReasonSchema>;
/** Every decision reason. */
export type ApplicationDecisionReason = z.infer<typeof ApplicationDecisionReasonSchema>;
/** A condition code. */
export type OfferConditionCode = z.infer<typeof OfferConditionCodeSchema>;
/** Why an offer was withdrawn. */
export type OfferWithdrawalReason = z.infer<typeof OfferWithdrawalReasonSchema>;
/** An offer's status. */
export type OfferStatus = z.infer<typeof OfferStatusSchema>;
/** Appeal grounds. */
export type AppealGrounds = z.infer<typeof AppealGroundsSchema>;
/** An appeal outcome reason. */
export type AppealOutcomeReason = z.infer<typeof AppealOutcomeReasonSchema>;
/** A staff action. */
export type OfferStaffAction = z.infer<typeof OfferStaffActionSchema>;
/** An applicant action. */
export type OfferApplicantAction = z.infer<typeof OfferApplicantActionSchema>;
/** One decision. */
export type ApplicationDecision = z.infer<typeof ApplicationDecisionSchema>;
/** One condition. */
export type OfferCondition = z.infer<typeof OfferConditionSchema>;
/** One offer. */
export type Offer = z.infer<typeof OfferSchema>;
/** One appeal. */
export type DecisionAppeal = z.infer<typeof DecisionAppealSchema>;
/** One decision for staff. */
export type StaffApplicationDecision = z.infer<typeof StaffApplicationDecisionSchema>;
/** One offer for staff. */
export type StaffOffer = z.infer<typeof StaffOfferSchema>;
/** One appeal for staff. */
export type StaffDecisionAppeal = z.infer<typeof StaffDecisionAppealSchema>;
/** The staff view. */
export type StaffOffersView = z.infer<typeof StaffOffersViewSchema>;
/** The applicant view. */
export type ApplicantOffersView = z.infer<typeof ApplicantOffersViewSchema>;
/** Body of a staff decision. */
export type DecideApplicationRequest = z.infer<typeof DecideApplicationRequestSchema>;
/** Body of an offer. */
export type IssueOfferRequest = z.infer<typeof IssueOfferRequestSchema>;
/** Body of a withdrawal. */
export type WithdrawOfferRequest = z.infer<typeof WithdrawOfferRequestSchema>;
/** Body of a condition decision. */
export type DecideOfferConditionRequest = z.infer<typeof DecideOfferConditionRequestSchema>;
/** Body of the applicant's answer. */
export type RespondToOfferRequest = z.infer<typeof RespondToOfferRequestSchema>;
/** Body of an appeal. */
export type FileAppealRequest = z.infer<typeof FileAppealRequestSchema>;
/** Body of an appeal decision. */
export type DecideAppealRequest = z.infer<typeof DecideAppealRequestSchema>;
/** One open appeal. */
export type DecisionAppealSummary = z.infer<typeof DecisionAppealSummarySchema>;
/** A page of open appeals. */
export type DecisionAppealPage = z.infer<typeof DecisionAppealPageSchema>;
/** Query of the appeal queue. */
export type ListDecisionAppealsQuery = z.infer<typeof ListDecisionAppealsQuerySchema>;
/** Why a waiver was requested. */
export type ConditionWaiverRequestReason = z.infer<typeof ConditionWaiverRequestReasonSchema>;
/** Why a waiver was approved or refused. */
export type ConditionWaiverDecisionReason = z.infer<typeof ConditionWaiverDecisionReasonSchema>;
/** Where a waiver stands. */
export type ConditionWaiverStatus = z.infer<typeof ConditionWaiverStatusSchema>;
/** One waiver for staff. */
export type StaffConditionWaiver = z.infer<typeof StaffConditionWaiverSchema>;
/** Body of a waiver request. */
export type RequestConditionWaiverRequest = z.infer<typeof RequestConditionWaiverRequestSchema>;
/** Body of a waiver decision. */
export type DecideConditionWaiverRequest = z.infer<typeof DecideConditionWaiverRequestSchema>;
/** One open waiver. */
export type ConditionWaiverSummary = z.infer<typeof ConditionWaiverSummarySchema>;
/** A page of open waivers. */
export type ConditionWaiverPage = z.infer<typeof ConditionWaiverPageSchema>;
/** Query of the waiver queue. */
export type ListConditionWaiversQuery = z.infer<typeof ListConditionWaiversQuerySchema>;
