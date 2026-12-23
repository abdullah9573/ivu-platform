import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';
import { ReasonCodeSchema } from './staff.js';

// HQ emergency access review and bulk-export limits (Milestone 1 task 57;
// SRS TEN-05; threat model TOP-6, Q-6). The routes act on the HQ tenant
// only, so the server fixes the tenant (never taken from the request):
//
// - GET /v1/break-glass-reviews and .../{reviewId}: the independent reviews
//   of ended break-glass grants, for holders of `core.break_glass.review`
//   (security_auditor). The worker opens one review per ended grant and
//   alerts every security auditor once.
// - POST /v1/break-glass-reviews/{reviewId}/record: the reviewer records
//   the outcome (fresh security-key sign-in; never the grantee, the
//   requester or an approver of the grant).
// - GET /v1/data-exports and .../{exportId}: restricted exports for holders
//   of `core.data_export.approve` (privacy_officer, security_auditor).
// - POST /v1/data-exports/{exportId}/approve and .../reject: the second
//   person's decision (fresh security-key sign-in; never the requester).
//
// Exports are requested by the modules that build them (tasks 52 and 66),
// not by a route of this task. Request schemas are strict: a field that
// would set a reviewer, an approver, a status or a tenant is refused with
// 400. Responses carry IDs, codes and counts only, plus the grant's stated
// purpose for the reviewer.

const UUID = z.uuid();

/** Path of the routes on one break-glass review. */
export const BreakGlassReviewParamsSchema = z.strictObject({ reviewId: UUID });

/** State of a break-glass review. */
export const BreakGlassReviewStatusSchema = z.enum(['pending', 'reviewed']);

/** The reviewer's verdict on how the emergency access was used. */
export const BreakGlassReviewOutcomeSchema = z.enum(['justified', 'not_justified']);

/** Body of POST /v1/break-glass-reviews/{reviewId}/record. */
export const RecordBreakGlassReviewRequestSchema = z
  .strictObject({
    outcome: BreakGlassReviewOutcomeSchema,
    /**
     * A code such as `purpose_exceeded`, given exactly when the use was not
     * justified: no free text (AUD-5).
     */
    findingCode: ReasonCodeSchema.optional(),
  })
  .refine((body) => (body.outcome === 'not_justified') === (body.findingCode !== undefined), {
    message: 'a finding code is given exactly when the use was not justified',
    path: ['findingCode'],
  });

/** A break-glass review as a security auditor sees it. */
export const BreakGlassReviewSchema = z.strictObject({
  id: UUID,
  /** The tenant of the break-glass grant and the grant itself. */
  grantTenantId: UUID,
  grantId: UUID,
  roleCode: z.string(),
  /** The purpose the requester stated for the emergency access. */
  purpose: z.string().nullable(),
  granteePersonId: UUID,
  requestedBy: UUID,
  approvedBy: UUID,
  secondApproverId: UUID,
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime().nullable(),
  /** When the grant stopped working: its end, or its revocation if earlier. */
  endedAt: z.iso.datetime(),
  endReason: z.enum(['expired', 'revoked']),
  status: BreakGlassReviewStatusSchema,
  outcome: BreakGlassReviewOutcomeSchema.nullable(),
  findingCode: ReasonCodeSchema.nullable(),
  reviewedBy: UUID.nullable(),
  reviewedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** Query of GET /v1/break-glass-reviews (oldest first, keyset pages). */
export const ListBreakGlassReviewsQuerySchema = PageQuerySchema.extend({
  status: BreakGlassReviewStatusSchema.optional(),
});

/** A page of break-glass reviews. */
export const BreakGlassReviewPageSchema = pageSchema(BreakGlassReviewSchema);

/** Path of the routes on one data export. */
export const DataExportParamsSchema = z.strictObject({ exportId: UUID });

/**
 * State of a data export. An open export past its end reads as `expired`:
 * a request nobody decided within 72 hours, or an approval not produced
 * within 24 hours.
 */
export const DataExportStatusSchema = z.enum([
  'requested',
  'approved',
  'rejected',
  'expired',
  'ready',
]);

/** What a data export is for; it decides the requester's permission. */
export const DataExportKindSchema = z.enum(['finance_report', 'tenant_offboarding']);

/** A restricted export as its approvers see it: IDs, codes and counts only. */
export const DataExportSchema = z.strictObject({
  id: UUID,
  /** Whose data: one tenant, or HQ for an export across tenants. */
  tenantId: UUID,
  kind: DataExportKindSchema,
  purposeCode: ReasonCodeSchema,
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
  /** People whose data is in it, tenants it spans and rows, as requested. */
  subjectCount: z.number().int().nonnegative(),
  tenantCount: z.number().int().positive(),
  rowCount: z.number().int().nonnegative(),
  containsPersonalData: z.boolean(),
  /** More than 500 people or more than one tenant (threat model Q-6). */
  isBulk: z.boolean(),
  status: DataExportStatusSchema,
  expiresAt: z.iso.datetime(),
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  releasedAt: z.iso.datetime().nullable(),
  releasedSubjectCount: z.number().int().nonnegative().nullable(),
  releasedTenantCount: z.number().int().positive().nullable(),
  releasedRowCount: z.number().int().nonnegative().nullable(),
});

/** Query of GET /v1/data-exports (oldest first, keyset pages). */
export const ListDataExportsQuerySchema = PageQuerySchema.extend({
  status: DataExportStatusSchema.optional(),
});

/** A page of data exports. */
export const DataExportPageSchema = pageSchema(DataExportSchema);

/** Path of the routes on one break-glass review. */
export type BreakGlassReviewParams = z.infer<typeof BreakGlassReviewParamsSchema>;
/** State of a break-glass review. */
export type BreakGlassReviewStatus = z.infer<typeof BreakGlassReviewStatusSchema>;
/** The reviewer's verdict. */
export type BreakGlassReviewOutcome = z.infer<typeof BreakGlassReviewOutcomeSchema>;
/** Body of POST /v1/break-glass-reviews/{reviewId}/record. */
export type RecordBreakGlassReviewRequest = z.infer<typeof RecordBreakGlassReviewRequestSchema>;
/** A break-glass review. */
export type BreakGlassReview = z.infer<typeof BreakGlassReviewSchema>;
/** Query of GET /v1/break-glass-reviews. */
export type ListBreakGlassReviewsQuery = z.infer<typeof ListBreakGlassReviewsQuerySchema>;
/** A page of break-glass reviews. */
export type BreakGlassReviewPage = z.infer<typeof BreakGlassReviewPageSchema>;
/** Path of the routes on one data export. */
export type DataExportParams = z.infer<typeof DataExportParamsSchema>;
/** State of a data export. */
export type DataExportStatus = z.infer<typeof DataExportStatusSchema>;
/** What a data export is for. */
export type DataExportKind = z.infer<typeof DataExportKindSchema>;
/** A restricted export. */
export type DataExport = z.infer<typeof DataExportSchema>;
/** Query of GET /v1/data-exports. */
export type ListDataExportsQuery = z.infer<typeof ListDataExportsQuerySchema>;
/** A page of data exports. */
export type DataExportPage = z.infer<typeof DataExportPageSchema>;
