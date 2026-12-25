import * as z from 'zod';

// Franchise renewal reminders and remediation (Milestone 1 task 50, go-live
// gate (e); SRS FMS-10 "notify owners before expiry, track remediation and
// renewal", FMS-06, FMS-08, HEF-12; milestone Decisions 24, 37 and 44).
//
// HQ (franchise_director: `franchise.renewal.manage`) works the renewal of
// a live franchise under `/v1/franchises/{tenantId}/renewal`: the case that
// the reminder job opens at the first reminder (or HQ opens earlier), the
// remediation items with their owner, due date and evidence (accepted by a
// second person), and the renewal decision: `renew` creates the next draft
// agreement version over the new term, which task 20's signing completes;
// it is refused while an item is open or without a fresh funding check
// (a sufficient check submitted for the renewal and checked after the case
// opened). `not_renew` lets the agreement lapse; HQ then moves the franchise
// to `expired` through the two-person `POST /v1/franchises/{tenantId}/
// expire`. Request schemas are strict: the tenant, the actors, the times,
// the case and every status but the requested one come from the server
// (threat model API-1, API-4).

const UUID = z.uuid();
const CIVIL_DATE = z.iso.date();
const INSTANT = z.iso.datetime({ offset: true });
const ROW_VERSION = z.number().int().min(1);

/** Path of one remediation item. */
export const RemediationItemParamsSchema = z.strictObject({ tenantId: UUID, itemId: UUID });

/**
 * When a renewal reminder falls due: the agreement version's renewal notice
 * date, 90, 30 and 7 days before expiry (those after the notice date), and
 * `lapsed`, the day after an unrenewed expiry (HQ only).
 */
export const RenewalMilestoneSchema = z.enum(['notice', 'days_90', 'days_30', 'days_7', 'lapsed']);

/** Where a renewal case stands. */
export const RenewalCaseStatusSchema = z.enum(['open', 'renewed', 'not_renewed']);

/** Why an agreement is not renewed (a code, never free text). */
export const NonRenewalReasonSchema = z.enum([
  'franchise_withdrew',
  'remediation_failed',
  'commercial_terms',
  'hq_decision',
]);

/** What a remediation item is about. */
export const RemediationCategorySchema = z.enum([
  'compliance',
  'finance',
  'academic_quality',
  'student_support',
  'safeguarding',
  'staffing',
  'teach_out',
  'other',
]);

/** Where a remediation item stands. */
export const RemediationStatusSchema = z.enum(['open', 'evidence_submitted', 'closed']);

/**
 * Who must put an item right: `franchise` when HQ recorded a current
 * franchise staff member as its owner (the franchise admin then submits its
 * evidence), `hq` otherwise (owner decision 2026-12-24). Set by the API.
 */
export const RemediationAssigneeSchema = z.enum(['hq', 'franchise']);

/** One evidence file submitted for an item. */
export const RemediationEvidenceSchema = z.strictObject({
  id: UUID,
  fileId: UUID,
  submittedBy: UUID,
  submittedAt: INSTANT,
});

/** One remediation item, its evidence newest first. */
export const RemediationItemSchema = z.strictObject({
  id: UUID,
  category: RemediationCategorySchema,
  description: z.string(),
  ownerPersonId: UUID,
  assignedTo: RemediationAssigneeSchema,
  dueOn: CIVIL_DATE,
  status: RemediationStatusSchema,
  /** Past its due date and not closed. */
  overdue: z.boolean(),
  escalatedAt: INSTANT.nullable(),
  closedBy: UUID.nullable(),
  closedAt: INSTANT.nullable(),
  closeEvidenceId: UUID.nullable(),
  createdBy: UUID,
  createdAt: INSTANT,
  rowVersion: ROW_VERSION,
  evidence: z.array(RemediationEvidenceSchema),
});

/** A renewal case and its remediation items. */
export const RenewalCaseSchema = z.strictObject({
  id: UUID,
  agreementVersionId: UUID,
  status: RenewalCaseStatusSchema,
  /** Null when the reminder job opened it. */
  openedBy: UUID.nullable(),
  openedAt: INSTANT,
  decidedBy: UUID.nullable(),
  decidedAt: INSTANT.nullable(),
  decisionReasonCode: z.string().nullable(),
  fundingCheckId: UUID.nullable(),
  renewalVersionId: UUID.nullable(),
  rowVersion: ROW_VERSION,
  items: z.array(RemediationItemSchema),
});

/** One reminder sent (each at most once per version and milestone). */
export const RenewalReminderSchema = z.strictObject({
  id: UUID,
  agreementVersionId: UUID,
  milestone: RenewalMilestoneSchema,
  dueOn: CIVIL_DATE,
  sentAt: INSTANT,
});

/** The franchise's current agreement version, as the enrollment gate reads it. */
export const RenewalAgreementVersionSchema = z.strictObject({
  id: UUID,
  versionNo: z.number().int().min(1),
  effectiveFrom: CIVIL_DATE,
  expiresOn: CIVIL_DATE,
  renewalNoticeOn: CIVIL_DATE,
  /** Past its expiry: new sales and enrolments are refused. */
  expired: z.boolean(),
});

/** HQ's view of a franchise's renewal. */
export const FranchiseRenewalSchema = z.strictObject({
  tenantId: UUID,
  tenantStatus: z.string(),
  currentVersion: RenewalAgreementVersionSchema.nullable(),
  /** The latest case (open or decided), or null before the first. */
  case: RenewalCaseSchema.nullable(),
  /** The reminders of the current version, oldest first. */
  reminders: z.array(RenewalReminderSchema),
});

/**
 * The franchise's own view of a remediation item (owner decision
 * 2026-12-25 on PR #140): no HQ staff person id. On an item assigned to the
 * franchise, `ownerPersonId` and an evidence's `submittedBy` are kept only
 * when they are current members of the franchise; on an HQ item they are
 * null; `createdBy` and `closedBy` (always HQ) are null.
 */
export const OwnRemediationItemSchema = RemediationItemSchema.extend({
  ownerPersonId: UUID.nullable(),
  createdBy: z.null(),
  closedBy: z.null(),
  evidence: z.array(RemediationEvidenceSchema.extend({ submittedBy: UUID.nullable() })),
});

/** The franchise's own view of a renewal case: `openedBy` and `decidedBy` (HQ) are null. */
export const OwnRenewalCaseSchema = RenewalCaseSchema.extend({
  openedBy: z.null(),
  decidedBy: z.null(),
  items: z.array(OwnRemediationItemSchema),
});

/** The franchise's own view of its renewal (`GET /v1/franchises/{tenantId}/renewal/own`). */
export const OwnFranchiseRenewalSchema = FranchiseRenewalSchema.extend({
  case: OwnRenewalCaseSchema.nullable(),
});

/** Body of opening a case for the current version before its first reminder. */
export const OpenRenewalCaseRequestSchema = z.strictObject({});

/** Body of a new remediation item. */
export const CreateRemediationItemRequestSchema = z.strictObject({
  category: RemediationCategorySchema,
  /** What must be put right; never a person's name or other personal data. */
  description: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[^\p{Cc}]+$/u),
  /** Current staff of the franchise or of HQ. */
  ownerPersonId: UUID,
  dueOn: CIVIL_DATE,
});

/** Body of evidence for an open item: a checked upload of the caller's own. */
export const SubmitRemediationEvidenceRequestSchema = z.strictObject({
  fileId: UUID,
  rowVersion: ROW_VERSION,
});

/** Body of the second person's decision on submitted evidence. */
export const DecideRemediationItemRequestSchema = z.strictObject({
  outcome: z.enum(['accepted', 'reopened']),
  rowVersion: ROW_VERSION,
});

/**
 * Body of the renewal decision. `renew` names the new term (the start
 * defaults to the day after the current version expires and may not leave
 * a gap); `not_renew` names its reason.
 */
export const RenewalDecisionRequestSchema = z.strictObject({
  decision: z.enum(['renew', 'not_renew']),
  rowVersion: ROW_VERSION,
  effectiveFrom: CIVIL_DATE.optional(),
  expiresOn: CIVIL_DATE.optional(),
  renewalNoticeDays: z.number().int().min(1).max(730).optional(),
  reasonCode: NonRenewalReasonSchema.optional(),
});

export type RenewalMilestone = z.infer<typeof RenewalMilestoneSchema>;
export type RenewalCaseStatus = z.infer<typeof RenewalCaseStatusSchema>;
export type NonRenewalReason = z.infer<typeof NonRenewalReasonSchema>;
export type RemediationCategory = z.infer<typeof RemediationCategorySchema>;
export type RemediationStatus = z.infer<typeof RemediationStatusSchema>;
export type RemediationAssignee = z.infer<typeof RemediationAssigneeSchema>;
export type RemediationEvidence = z.infer<typeof RemediationEvidenceSchema>;
export type RemediationItem = z.infer<typeof RemediationItemSchema>;
export type RenewalCase = z.infer<typeof RenewalCaseSchema>;
export type RenewalReminder = z.infer<typeof RenewalReminderSchema>;
export type RenewalAgreementVersion = z.infer<typeof RenewalAgreementVersionSchema>;
export type FranchiseRenewal = z.infer<typeof FranchiseRenewalSchema>;
export type OwnRemediationItem = z.infer<typeof OwnRemediationItemSchema>;
export type OwnRenewalCase = z.infer<typeof OwnRenewalCaseSchema>;
export type OwnFranchiseRenewal = z.infer<typeof OwnFranchiseRenewalSchema>;
export type OpenRenewalCaseRequest = z.infer<typeof OpenRenewalCaseRequestSchema>;
export type CreateRemediationItemRequest = z.infer<typeof CreateRemediationItemRequestSchema>;
export type SubmitRemediationEvidenceRequest = z.infer<
  typeof SubmitRemediationEvidenceRequestSchema
>;
export type DecideRemediationItemRequest = z.infer<typeof DecideRemediationItemRequestSchema>;
export type RenewalDecisionRequest = z.infer<typeof RenewalDecisionRequestSchema>;
