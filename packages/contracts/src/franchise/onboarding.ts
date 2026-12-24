import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';
import { TenantStatusChangeSchema } from '../tenancy/lifecycle.js';
import { FranchiseReasonCodeSchema } from './applications.js';

// Franchise onboarding and activation (Milestone 1 task 21; SRS FMS-07,
// FMS-08, OPS-05, REG-06, HEF-12, §27 `POST /v1/franchises/{id}/activate`;
// milestone Decisions 9, 12, 18, 30, 37 and 44).
//
// HQ (franchise_director: `franchise.lifecycle.activate`) works through the
// onboarding of a contracted franchise under `/v1/tenants/{tenantId}/
// onboarding`: the FMS-07 checklist and the HEF items that gate the pilot,
// the franchise's authorized domains (verified by a DNS TXT record), and the
// teach-out plan with its funding. HQ finance (hq_finance_approver:
// `franchise.funding.check`) checks the funding evidence and reads the same
// view at `.../onboarding/funding-review` (owner decision 2026-12-23).
// The franchise's staff admins record
// staff checks (OPS-05) under `/v1/tenants/{tenantId}/staff-checks`. The
// lifecycle steps are under `/v1/franchises/{tenantId}`: contract, start
// onboarding, activate, suspend, reinstate and terminate, with the second
// person's approval, rejection or review. Activation is refused while any
// precondition is missing (`GET .../activation-readiness` lists them).
// Request schemas are strict: the tenant, the actors, the times and every
// status but the requested one come from the server, never from the body
// (threat model API-1, API-4). Money is minor units as a string of digits.

const UUID = z.uuid();
const CIVIL_DATE = z.iso.date();
const INSTANT = z.iso.datetime({ offset: true });
const REASON_TEXT = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\p{Cc}]+$/u);

/** Path of the onboarding and staff-check routes of one tenant. */
export const OnboardingTenantParamsSchema = z.strictObject({ tenantId: UUID });

/**
 * The FMS-07 checklist items and the HEF items that gate the pilot
 * (Decisions 30). HEF-12 is the teach-out plan, which has its own routes.
 */
export const OnboardingTaskCodeSchema = z.enum([
  'authorized_domains',
  'staff_identities',
  'staff_training',
  'payment_configuration',
  'compliance_checklist',
  'refund_rules',
  'complaints_appeals',
  'hef_01_degree_authority',
  'hef_02_academic_credits',
  'hef_03_transnational_publication',
  'hef_04_academic_governance',
  'hef_15_regulatory_reporting',
]);

/** Where a checklist item stands; `open` until an entry is recorded. */
export const OnboardingTaskStatusSchema = z.enum(['open', 'done', 'not_applicable', 'reopened']);

/** Path of one checklist item. */
export const OnboardingTaskParamsSchema = z.strictObject({
  tenantId: UUID,
  code: OnboardingTaskCodeSchema,
});

/**
 * Body of `POST .../onboarding/tasks/{code}`: a new entry. `not_applicable`
 * only for `payment_configuration` (HQ collects, Q-8) and
 * `hef_15_regulatory_reporting` (Decisions 30); compliance and HEF items
 * carry evidence (a checked upload of purpose
 * `franchise.onboarding_evidence`); `not_applicable` and `reopened` carry a
 * reason code.
 */
export const RecordOnboardingTaskRequestSchema = z.strictObject({
  status: z.enum(['done', 'not_applicable', 'reopened']),
  evidenceFileId: UUID.optional(),
  reasonCode: FranchiseReasonCodeSchema.optional(),
});

/** One checklist item as it stands (its latest entry). */
export const OnboardingTaskSchema = z.strictObject({
  code: OnboardingTaskCodeSchema,
  status: OnboardingTaskStatusSchema,
  evidenceFileId: UUID.nullable(),
  reasonCode: FranchiseReasonCodeSchema.nullable(),
  recordedBy: UUID.nullable(),
  recordedAt: INSTANT.nullable(),
});

/** Where an authorized domain stands. */
export const TenantDomainStatusSchema = z.enum(['pending', 'verified', 'revoked']);

/** A lower-case host name of at least two labels. */
export const DomainNameSchema = z
  .string()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/);

/** Body of `POST .../onboarding/domains`. */
export const AddTenantDomainRequestSchema = z.strictObject({ domain: DomainNameSchema });

/** Path of one domain. */
export const TenantDomainParamsSchema = z.strictObject({ tenantId: UUID, domainId: UUID });

/**
 * An authorized domain. To verify it, publish a TXT record named
 * `txtRecordName` whose value is `txtRecordValue`, then call verify.
 */
export const TenantDomainSchema = z.strictObject({
  id: UUID,
  domain: DomainNameSchema,
  status: TenantDomainStatusSchema,
  txtRecordName: z.string(),
  txtRecordValue: z.string(),
  addedBy: UUID,
  verifiedBy: UUID.nullable(),
  verifiedAt: INSTANT.nullable(),
  revokedAt: INSTANT.nullable(),
  rowVersion: z.number().int().positive(),
});

/** Where a teach-out plan stands; `active` comes with the exit workflow (task 51). */
export const TeachOutPlanStatusSchema = z.enum(['draft', 'approved', 'active', 'closed']);

/** Body of `POST .../onboarding/teach-out-plans`: a checked upload of purpose `franchise.teach_out_plan`. */
export const CreateTeachOutPlanRequestSchema = z.strictObject({ planFileId: UUID });

/** Path of one plan. */
export const TeachOutPlanParamsSchema = z.strictObject({ tenantId: UUID, planId: UUID });

/** Body of the approval of a plan: the row version the approver reviewed. */
export const ApproveTeachOutPlanRequestSchema = z.strictObject({
  rowVersion: z.number().int().positive(),
});

/** Why funding evidence is submitted (Decisions 37, 44). */
export const FundingCheckReasonSchema = z.enum([
  'activation',
  'term_start',
  'enrolment_rise',
  'renewal',
  'top_up',
]);

/** The instrument HQ holds (Decisions 37). */
export const FundingInstrumentSchema = z.enum(['deposit', 'bank_guarantee']);

/** Where a funding check stands; `funded` only after a `sufficient` check. */
export const FundingCheckStatusSchema = z.enum([
  'submitted',
  'sufficient',
  'shortfall',
  'evidence_rejected',
]);

/**
 * Body of `POST .../teach-out-plans/{planId}/funding-checks`. All amounts in
 * one currency; the requirement is max(termCost, deliveryCostSixMonths)
 * (Decisions 37). The evidence is a checked bank letter or escrow statement
 * (purpose `franchise.teach_out_funding`).
 */
export const SubmitFundingCheckRequestSchema = z.strictObject({
  reason: FundingCheckReasonSchema,
  recheckId: UUID.optional(),
  instrument: FundingInstrumentSchema,
  currency: CurrencyCodeSchema,
  amountMinor: MinorUnitsSchema,
  termCostMinor: MinorUnitsSchema,
  deliveryCostSixMonthsMinor: MinorUnitsSchema,
  evidenceFileId: UUID,
  enrolledCount: z.number().int().min(0).max(10_000_000),
});

/** Path of one funding check. */
export const FundingCheckParamsSchema = z.strictObject({
  tenantId: UUID,
  planId: UUID,
  checkId: UUID,
});

/**
 * Body of the HQ check of funding evidence: `confirmed` (the outcome then
 * follows from the amounts) or `evidence_rejected`.
 */
export const DecideFundingCheckRequestSchema = z.strictObject({
  verdict: z.enum(['confirmed', 'evidence_rejected']),
  reasonCode: FranchiseReasonCodeSchema,
  rowVersion: z.number().int().positive(),
});

/** One funding check. */
export const FundingCheckSchema = z.strictObject({
  id: UUID,
  planId: UUID,
  reason: FundingCheckReasonSchema,
  recheckId: UUID.nullable(),
  instrument: FundingInstrumentSchema,
  currency: CurrencyCodeSchema,
  amountMinor: MinorUnitsSchema,
  termCostMinor: MinorUnitsSchema,
  deliveryCostSixMonthsMinor: MinorUnitsSchema,
  requiredMinor: MinorUnitsSchema,
  evidenceFileId: UUID,
  enrolledCount: z.number().int().min(0),
  status: FundingCheckStatusSchema,
  submittedBy: UUID,
  submittedAt: INSTANT,
  checkedBy: UUID.nullable(),
  checkedAt: INSTANT.nullable(),
  checkedOn: CIVIL_DATE.nullable(),
  rowVersion: z.number().int().positive(),
});

/** A funding re-check the job opened (Decisions 44). */
export const FundingRecheckSchema = z.strictObject({
  id: UUID,
  trigger: z.enum(['term_start', 'enrolment_rise']),
  enrolledCount: z.number().int().min(0).nullable(),
  openedAt: INSTANT,
  /** The funding check that answered it, if any. */
  answeredBy: UUID.nullable(),
});

/** One teach-out plan with its funding checks, newest first. */
export const TeachOutPlanSchema = z.strictObject({
  id: UUID,
  versionNo: z.number().int().positive(),
  successorTenantId: UUID,
  planFileId: UUID,
  status: TeachOutPlanStatusSchema,
  preparedBy: UUID,
  approvedBy: UUID.nullable(),
  approvedAt: INSTANT.nullable(),
  rowVersion: z.number().int().positive(),
  createdAt: INSTANT,
  fundingChecks: z.array(FundingCheckSchema),
});

/** A missing precondition of contracting or activating a franchise. */
export const LifecycleBlockerSchema = z.enum([
  'franchise.activation_agreement_unsigned',
  'franchise.activation_due_diligence_incomplete',
  'franchise.activation_checklist_incomplete',
  'franchise.activation_domain_unverified',
  'franchise.activation_teach_out_unapproved',
  'franchise.activation_teach_out_unfunded',
  'franchise.activation_requester_is_checker',
  'franchise.activation_approver_is_preparer',
  'compliance.country_not_approved',
  'compliance.country_review_incomplete',
  'compliance.country_signoffs_incomplete',
]);

/** The onboarding of a franchise as it stands. */
export const OnboardingSchema = z.strictObject({
  tenantId: UUID,
  tenantStatus: z.string(),
  tasks: z.array(OnboardingTaskSchema),
  domains: z.array(TenantDomainSchema),
  teachOutPlans: z.array(TeachOutPlanSchema),
  /** Whether the latest decided funding check of an approved plan is sufficient. */
  funded: z.boolean(),
  openRechecks: z.array(FundingRecheckSchema),
  /** What activation still needs, for the caller as the requester. */
  activationBlockers: z.array(LifecycleBlockerSchema),
});

/** Kinds of staff checks (OPS-05). */
export const StaffCheckKindSchema = z.enum(['training', 'background_check', 'certification']);

/** Outcomes of a staff check; `not_applicable` only for a background check where the law forbids it. */
export const StaffCheckOutcomeSchema = z.enum(['passed', 'failed', 'not_applicable']);

/**
 * Body of `POST /v1/tenants/{tenantId}/staff-checks`. Training and
 * certification passes carry evidence (purpose `franchise.staff_check`);
 * background check documents are never uploaded (special-category data).
 */
export const RecordStaffCheckRequestSchema = z.strictObject({
  membershipId: UUID,
  kind: StaffCheckKindSchema,
  outcome: StaffCheckOutcomeSchema,
  checkedOn: CIVIL_DATE,
  expiresOn: CIVIL_DATE.optional(),
  evidenceFileId: UUID.optional(),
  reasonCode: FranchiseReasonCodeSchema.optional(),
});

/** One staff check. */
export const StaffCheckSchema = z.strictObject({
  id: UUID,
  membershipId: UUID,
  kind: StaffCheckKindSchema,
  outcome: StaffCheckOutcomeSchema,
  checkedOn: CIVIL_DATE,
  expiresOn: CIVIL_DATE.nullable(),
  evidenceFileId: UUID.nullable(),
  reasonCode: FranchiseReasonCodeSchema.nullable(),
  recordedBy: UUID,
  recordedAt: INSTANT,
  /** False once expired or replaced by a later check of the same kind. */
  current: z.boolean(),
});

/** The staff checks of a tenant, newest first. */
export const StaffCheckListSchema = z.strictObject({ items: z.array(StaffCheckSchema) });

// ---------------------------------------------------------------------------
// Lifecycle steps (`/v1/franchises/{tenantId}/...`)
// ---------------------------------------------------------------------------

/** Path of the lifecycle routes (SRS §27 `/v1/franchises/{id}`). */
export const FranchiseParamsSchema = z.strictObject({ tenantId: UUID });

/** Path of one pending or applied lifecycle change. */
export const FranchiseChangeParamsSchema = z.strictObject({ tenantId: UUID, changeId: UUID });

/** Body of a lifecycle step: a reason code and optional confidential staff text. */
export const LifecycleStepRequestSchema = z.strictObject({
  reasonCode: FranchiseReasonCodeSchema,
  reason: REASON_TEXT.optional(),
});

/** What a franchise needs before contracting or activation, for the caller. */
export const ActivationReadinessSchema = z.strictObject({
  tenantId: UUID,
  tenantStatus: z.string(),
  contractBlockers: z.array(LifecycleBlockerSchema),
  activationBlockers: z.array(LifecycleBlockerSchema),
});

/** A lifecycle change and its approval evidence (task 15's shape). */
export const FranchiseLifecycleChangeSchema = TenantStatusChangeSchema;

/** Body of `POST .../onboarding/tasks/{code}`. */
export type RecordOnboardingTaskRequest = z.infer<typeof RecordOnboardingTaskRequestSchema>;
/** One checklist item. */
export type OnboardingTask = z.infer<typeof OnboardingTaskSchema>;
/** A checklist item code. */
export type OnboardingTaskCode = z.infer<typeof OnboardingTaskCodeSchema>;
/** Body of `POST .../onboarding/domains`. */
export type AddTenantDomainRequest = z.infer<typeof AddTenantDomainRequestSchema>;
/** An authorized domain. */
export type TenantDomain = z.infer<typeof TenantDomainSchema>;
/** Body of `POST .../teach-out-plans`. */
export type CreateTeachOutPlanRequest = z.infer<typeof CreateTeachOutPlanRequestSchema>;
/** Body of a plan approval. */
export type ApproveTeachOutPlanRequest = z.infer<typeof ApproveTeachOutPlanRequestSchema>;
/** Body of a funding submission. */
export type SubmitFundingCheckRequest = z.infer<typeof SubmitFundingCheckRequestSchema>;
/** Body of a funding check decision. */
export type DecideFundingCheckRequest = z.infer<typeof DecideFundingCheckRequestSchema>;
/** One funding check. */
export type FundingCheck = z.infer<typeof FundingCheckSchema>;
/** A funding re-check. */
export type FundingRecheck = z.infer<typeof FundingRecheckSchema>;
/** One teach-out plan. */
export type TeachOutPlan = z.infer<typeof TeachOutPlanSchema>;
/** A missing lifecycle precondition. */
export type LifecycleBlocker = z.infer<typeof LifecycleBlockerSchema>;
/** The onboarding of a franchise. */
export type Onboarding = z.infer<typeof OnboardingSchema>;
/** Body of a staff check. */
export type RecordStaffCheckRequest = z.infer<typeof RecordStaffCheckRequestSchema>;
/** One staff check. */
export type StaffCheck = z.infer<typeof StaffCheckSchema>;
/** The staff checks of a tenant. */
export type StaffCheckList = z.infer<typeof StaffCheckListSchema>;
/** Body of a lifecycle step. */
export type LifecycleStepRequest = z.infer<typeof LifecycleStepRequestSchema>;
/** Contract and activation readiness. */
export type ActivationReadiness = z.infer<typeof ActivationReadinessSchema>;
