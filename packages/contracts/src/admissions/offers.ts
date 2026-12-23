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

/** What must be shown for a conditional offer. */
export const OfferConditionCodeSchema = z.enum([
  'final_transcript',
  'english_test_result',
  'qualification_completion',
  'original_documents',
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

/** One condition of an offer. */
export const OfferConditionSchema = z.strictObject({
  id: UUID,
  code: OfferConditionCodeSchema,
  status: z.enum(['pending', 'met', 'failed']),
  method: z.enum(['document', 'video_call', 'post']).nullable(),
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
    .array(OfferConditionCodeSchema)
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
