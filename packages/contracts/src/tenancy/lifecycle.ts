import * as z from 'zod';
import { TenantStatusSchema } from './tenants.js';

// The franchise lifecycle (Milestone 1 task 15; FMS-08; data model 2.2
// `tenants`, `tenant_status_changes`; milestone Decisions 9 and 12). The
// rules live in the database (core.set_tenant_status() and its approval
// functions); these schemas are the shapes the lifecycle endpoints of task
// 21 accept and return, proposed here first so the web app can build on them
// (milestone rule "contract first"). Request schemas are strict: the tenant,
// the actor, the approval kind and every status but the target come from the
// server, never from the body (threat model API-1, API-4).

/** A reason code: a lower-case code, never free text (audit and outbox carry it). */
export const TenantStatusReasonCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * How a transition is approved (Decisions 9 and 12): `single` by one HQ
 * holder of the permission; `single_reviewed` (suspension) by one
 * `franchise_director`, reviewed afterwards by a second; `two_person`
 * (activation, reinstatement, expiry, termination, exit) requested by one
 * and approved by another before it takes effect.
 */
export const TenantStatusApprovalSchema = z.enum(['single', 'single_reviewed', 'two_person']);

/** Where a change stands: two-person changes wait in `pending` until decided. */
export const TenantStatusChangeStateSchema = z.enum([
  'pending',
  'applied',
  'rejected',
  'expired',
  'superseded',
]);

/** The outcome of the review that follows a suspension. */
export const SuspensionReviewOutcomeSchema = z.enum(['upheld', 'overturned']);

/** Where the review of a suspension stands; null for other changes. */
export const SuspensionReviewStateSchema = z.enum(['pending', 'upheld', 'overturned']);

/**
 * Staff free text: 1 to 1000 characters without control characters. Stored
 * as confidential (data model 2.18) and never sent to audit or outbox.
 */
const REASON_TEXT = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\p{Cc}]+$/u);

/** Body of a status change request (task 21 routes; with an `Idempotency-Key` header). */
export const TenantStatusChangeRequestSchema = z.strictObject({
  toStatus: TenantStatusSchema,
  reasonCode: TenantStatusReasonCodeSchema,
  reason: REASON_TEXT.optional(),
});

/** Body of a rejection of a pending two-person change. */
export const RejectTenantStatusChangeRequestSchema = z.strictObject({
  reasonCode: TenantStatusReasonCodeSchema,
});

/** Body of the review that follows a suspension. */
export const ReviewSuspensionRequestSchema = z.strictObject({
  outcome: SuspensionReviewOutcomeSchema,
  reasonCode: TenantStatusReasonCodeSchema,
});

/** Path parameters of a route on one status change of one tenant. */
export const TenantStatusChangeParamsSchema = z.strictObject({
  tenantId: z.uuid(),
  changeId: z.uuid(),
});

/**
 * One status change and its approval evidence. The free-text reason is not
 * part of the response: it is confidential, stays on the change row (read
 * only by HQ callers) and is never copied to the status history.
 */
export const TenantStatusChangeSchema = z.strictObject({
  id: z.uuid(),
  tenantId: z.uuid(),
  fromStatus: TenantStatusSchema,
  toStatus: TenantStatusSchema,
  approval: TenantStatusApprovalSchema,
  state: TenantStatusChangeStateSchema,
  reasonCode: TenantStatusReasonCodeSchema,
  requestedBy: z.uuid(),
  requestedAt: z.iso.datetime(),
  /** When a pending two-person change lapses; null for the others. */
  expiresAt: z.iso.datetime().nullable(),
  decidedBy: z.uuid().nullable(),
  decidedAt: z.iso.datetime().nullable(),
  appliedAt: z.iso.datetime().nullable(),
  reviewState: SuspensionReviewStateSchema.nullable(),
  reviewedBy: z.uuid().nullable(),
  reviewedAt: z.iso.datetime().nullable(),
});

/**
 * The action a pending change waits for, which names its approve or review
 * route under `/v1/franchises/{tenantId}/...` (task 15b).
 */
export const PendingLifecycleActionSchema = z.enum([
  'activate',
  'suspension_review',
  'reinstate',
  'terminate',
  'expire',
  'exit',
]);

/** Query of the pending lifecycle change list (task 15b). */
export const PendingLifecycleChangeQuerySchema = z.strictObject({
  status: z.literal('pending'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * One change waiting for a second HQ person: a two-person request not yet
 * decided, or a suspension not yet reviewed.
 */
export const PendingLifecycleChangeSchema = TenantStatusChangeSchema.extend({
  action: PendingLifecycleActionSchema,
  /**
   * The caller holds the change's permission and is not its requester (four
   * eyes). The database decides again on approval and may still refuse, for
   * example `tenancy.tenant_change_requester_inactive` when the requester
   * no longer holds the permission, or a change that lapsed meanwhile.
   */
  mayApprove: z.boolean(),
});

/** The pending changes the caller may act on, oldest first. */
export const PendingLifecycleChangeListSchema = z.strictObject({
  items: z.array(PendingLifecycleChangeSchema),
  /** More pending changes exist beyond `limit`. */
  hasMore: z.boolean(),
});

/** The action a pending change waits for. */
export type PendingLifecycleAction = z.infer<typeof PendingLifecycleActionSchema>;
/** Query of the pending change list. */
export type PendingLifecycleChangeQuery = z.infer<typeof PendingLifecycleChangeQuerySchema>;
/** One pending change. */
export type PendingLifecycleChange = z.infer<typeof PendingLifecycleChangeSchema>;
/** The pending change list. */
export type PendingLifecycleChangeList = z.infer<typeof PendingLifecycleChangeListSchema>;
/** Body of a status change request. */
export type TenantStatusChangeRequest = z.infer<typeof TenantStatusChangeRequestSchema>;
/** Body of a rejection. */
export type RejectTenantStatusChangeRequest = z.infer<typeof RejectTenantStatusChangeRequestSchema>;
/** Body of a suspension review. */
export type ReviewSuspensionRequest = z.infer<typeof ReviewSuspensionRequestSchema>;
/** One status change and its approval evidence. */
export type TenantStatusChange = z.infer<typeof TenantStatusChangeSchema>;
/** How a transition is approved. */
export type TenantStatusApproval = z.infer<typeof TenantStatusApprovalSchema>;
/** A tenant status. */
export type TenantStatus = z.infer<typeof TenantStatusSchema>;
