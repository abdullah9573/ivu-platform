import * as z from 'zod';
import { InstantSchema } from './academic-structure.js';

// Student transfers between franchises (Milestone 1 task 30; data model
// 2.7; SRS OPS-06 "support approved transfer across franchises, with
// effective dates ... transfer preserves completed courses, attempts and
// grades without duplicate enrollment", FMS-08, REG-06; owner decision
// 2026-12-19; Q-20). The HQ registrar requests a transfer of one program
// enrollment; the receiving franchise accepts or declines; the sending
// franchise may comment once within the time limit and can never refuse;
// a second HQ registrar approves, effective now or on a later day when the
// worker completes it. Reasons and comments
// are fixed codes, never free text. A franchise never sees the other
// franchise's id: its own list says only whether a transfer is incoming
// or outgoing.

const UUID = z.uuid();

/** The status of a transfer (sis.transfers.status). */
export const TransferStatusSchema = z.enum([
  'requested',
  'accepted',
  'declined',
  'approved',
  'completed',
  'rejected',
]);
/** The sending franchise's comment. */
export const TransferCommentCodeSchema = z.enum([
  'no_objection',
  'outstanding_coursework',
  'outstanding_balance',
  'support_needs_handover',
  'other_matter',
]);
/** Why the receiving franchise declines. */
export const TransferDeclineReasonSchema = z.enum([
  'no_capacity',
  'program_not_offered',
  'location_not_served',
  'other_reason',
]);
/** Why HQ rejects. */
export const TransferRejectReasonSchema = z.enum([
  'academic_reason',
  'compliance_reason',
  'student_withdrew_request',
  'other_reason',
]);
/** Whether a franchise receives or sends a transfer. */
export const TransferDirectionSchema = z.enum(['incoming', 'outgoing']);

/** Body of a request: the program enrollment and the receiving franchise. */
export const RequestTransferRequestSchema = z.strictObject({
  programEnrollmentId: UUID,
  toTenantId: UUID,
});
/** Path of one transfer (HQ routes). */
export const TransferParamsSchema = z.strictObject({ transferId: UUID });
/** Path of one transfer on a franchise tenant. */
export const TenantTransferParamsSchema = z.strictObject({ tenantId: UUID, transferId: UUID });
/** Path of a franchise tenant's transfers. */
export const TenantTransfersParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of a student's transfers. */
export const StudentTransfersParamsSchema = z.strictObject({ studentId: UUID });
/** Body of a decline. */
export const DeclineTransferRequestSchema = z.strictObject({
  reasonCode: TransferDeclineReasonSchema,
});
/** Body of the sending franchise's comment. */
export const CommentOnTransferRequestSchema = z.strictObject({
  commentCode: TransferCommentCodeSchema,
});
/**
 * Body of HQ's approval: effective now (no day, or a past one) or on a
 * later day within a year (OPS-06 "with effective dates").
 */
export const ApproveTransferRequestSchema = z.strictObject({
  effectiveAt: InstantSchema.optional(),
});
/** Body of HQ's rejection. */
export const RejectTransferRequestSchema = z.strictObject({
  reasonCode: TransferRejectReasonSchema,
});

/** A transfer as the student and HQ read it (both franchises named). */
export const TransferSchema = z.strictObject({
  id: UUID,
  studentId: UUID,
  programEnrollmentId: UUID,
  fromTenantId: UUID,
  toTenantId: UUID,
  status: TransferStatusSchema,
  requestedAt: InstantSchema,
  commentDeadline: InstantSchema,
  senderCommentCode: TransferCommentCodeSchema.nullable(),
  acceptedAt: InstantSchema.nullable(),
  /** When it takes (or took) effect, once approved. */
  effectiveAt: InstantSchema.nullable(),
  /** When the links moved. */
  completedAt: InstantSchema.nullable(),
  decidedAt: InstantSchema.nullable(),
  decisionReasonCode: z.string().nullable(),
  rowVersion: z.int().positive(),
});
/** A student's transfers. */
export const StudentTransferListSchema = z.strictObject({ items: z.array(TransferSchema) });

/** A transfer as a franchise admin reads it: never the other franchise. */
export const TenantTransferSchema = z.strictObject({
  id: UUID,
  direction: TransferDirectionSchema,
  studentId: UUID,
  programEnrollmentId: UUID,
  programVersionId: UUID,
  status: TransferStatusSchema,
  requestedAt: InstantSchema,
  commentDeadline: InstantSchema,
  /** The sending franchise's own comment; always null on an incoming transfer. */
  senderCommentCode: TransferCommentCodeSchema.nullable(),
  effectiveAt: InstantSchema.nullable(),
  rowVersion: z.int().positive(),
});
/** A franchise's incoming and outgoing transfers (newest first, at most 200). */
export const TenantTransferListSchema = z.strictObject({ items: z.array(TenantTransferSchema) });

/** A transfer status. */
export type TransferStatus = z.infer<typeof TransferStatusSchema>;
/** A sending franchise's comment code. */
export type TransferCommentCode = z.infer<typeof TransferCommentCodeSchema>;
/** A receiving franchise's decline reason. */
export type TransferDeclineReason = z.infer<typeof TransferDeclineReasonSchema>;
/** HQ's rejection reason. */
export type TransferRejectReason = z.infer<typeof TransferRejectReasonSchema>;
/** Body of HQ's approval. */
export type ApproveTransferRequest = z.infer<typeof ApproveTransferRequestSchema>;
/** Body of a request. */
export type RequestTransferRequest = z.infer<typeof RequestTransferRequestSchema>;
/** A transfer as the student and HQ read it. */
export type Transfer = z.infer<typeof TransferSchema>;
/** A student's transfers. */
export type StudentTransferList = z.infer<typeof StudentTransferListSchema>;
/** A transfer as a franchise reads it. */
export type TenantTransfer = z.infer<typeof TenantTransferSchema>;
/** A franchise's transfers. */
export type TenantTransferList = z.infer<typeof TenantTransferListSchema>;
/** Body of the decline of an incoming transfer. */
export type DeclineTransferRequest = z.infer<typeof DeclineTransferRequestSchema>;
/** Body of the sending franchise's comment. */
export type CommentOnTransferRequest = z.infer<typeof CommentOnTransferRequestSchema>;
