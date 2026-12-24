import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';

// The exit of an ended franchise (Milestone 1 task 51, go-live gate (e);
// SRS FMS-10 "revoke local access on termination, reconcile funds and
// transfer students to HQ or approved successor", REG-06, §27 ExitPlan).
// Once the franchise is `terminated` or `expired` (two-person lifecycle
// steps), an HQ holder of `franchise.exit.approve` opens its exit case (the
// approved teach-out plan becomes active), removes every franchise person's
// access, moves every student out of the franchise (their record and
// learning stay with HQ, untouched) and settles the refunds of the
// franchise's book; then one HQ person requests `exited` and a second
// approves it (`POST /v1/franchises/{tenantId}/exit`). Request schemas are
// strict: the actors, the times and the plan come from the server.

const UUID = z.uuid();
const INSTANT = z.iso.datetime({ offset: true });

/** What still stops the exit, as codes the console words itself. */
export const ExitBlockerSchema = z.enum([
  'franchise.exit_case_missing',
  'franchise.exit_teach_out_not_active',
  'franchise.exit_access_not_removed',
  'franchise.exit_students_not_moved',
  'franchise.exit_refunds_open',
]);

/** One succeeded payment of the franchise's book and what of it is not refunded. */
export const ExitRefundPaymentSchema = z.strictObject({
  paymentId: UUID,
  currency: CurrencyCodeSchema,
  paidMinor: MinorUnitsSchema,
  /** Refunds succeeded or still in flight; rejected and failed ones do not count. */
  refundedMinor: MinorUnitsSchema,
  /** What the franchise-closed rule (task 54) would still refund. */
  remainingMinor: MinorUnitsSchema,
});

/** The refund obligations of the franchise's own book (task 54 rules). */
export const ExitRefundObligationsSchema = z.strictObject({
  /** Refunds requested, approved or sent: the exit waits until each is final. */
  refundsInFlight: z.number().int().min(0),
  /** Payments of the book still pending at the provider: listed for HQ, they may still succeed. */
  paymentsPending: z.number().int().min(0),
  /** Payments with something left to refund under the franchise-closed rule (at most 200). */
  payments: z.array(ExitRefundPaymentSchema).max(200),
  /** True when more payments have something left than the list shows. */
  paymentsTruncated: z.boolean(),
});

/** The exit case of a franchise. */
export const ExitCaseSchema = z.strictObject({
  tenantId: UUID,
  id: UUID,
  /** Null only for a franchise that never had a student (no approved plan needed). */
  teachOutPlanId: UUID.nullable(),
  successorTenantId: UUID,
  openedBy: UUID,
  openedAt: INSTANT,
  accessRemovedBy: UUID.nullable(),
  accessRemovedAt: INSTANT.nullable(),
  studentsMovedBy: UUID.nullable(),
  studentsMovedAt: INSTANT.nullable(),
  rowVersion: z.number().int().min(1),
  /** Empty when the exit may be requested. */
  blockers: z.array(ExitBlockerSchema),
  refunds: ExitRefundObligationsSchema,
});

/** Body of an exit step (with an Idempotency-Key header and a fresh step-up). */
export const ExitStepRequestSchema = z.strictObject({});

/** What a step did, besides the case after it. */
export const ExitStepResultSchema = z.strictObject({
  exitCase: ExitCaseSchema,
  /** Memberships ended, or student links closed, by this call (0 on a repeat). */
  changed: z.number().int().min(0),
});

/** The exit case of a franchise. */
export type ExitCase = z.infer<typeof ExitCaseSchema>;
/** An exit blocker code. */
export type ExitBlocker = z.infer<typeof ExitBlockerSchema>;
/** The refund obligations of the franchise's book. */
export type ExitRefundObligations = z.infer<typeof ExitRefundObligationsSchema>;
/** What an exit step did. */
export type ExitStepResult = z.infer<typeof ExitStepResultSchema>;
