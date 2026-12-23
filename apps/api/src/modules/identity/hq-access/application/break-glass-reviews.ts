import { NotFoundException } from '@nestjs/common';
import type {
  BreakGlassReview,
  BreakGlassReviewStatus,
  RecordBreakGlassReviewRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  refusalsMapped,
  resourceIdOf,
  staffContext,
  staffWrite,
  type StaffCaller,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';

// Independent review of ended break-glass grants behind the staff routes
// (Milestone 1 task 57; SRS TEN-05; threat model TOP-6). Every rule lives in
// the database (migration 20261223170000): the worker opens one review per
// ended grant and alerts every security auditor once
// (core.open_break_glass_reviews()); only a holder of
// `core.break_glass.review` on HQ through a standard grant reads and
// records reviews, and never the grantee, the requester or an approver of
// the grant (core.record_break_glass_review() and a CHECK). The route adds
// the security-key step-up and the idempotency key; the tenant is always
// HQ, fixed on the server.

interface ReviewRow extends Record<string, unknown> {
  id_out: string;
  grant_tenant_id_out: string;
  grant_id_out: string;
  role_code_out: string;
  purpose_out: string | null;
  grantee_person_id_out: string;
  requested_by_out: string;
  approved_by_out: string;
  second_approver_id_out: string;
  valid_from_ms: number;
  valid_to_ms: number | null;
  ended_at_ms: number;
  end_reason_out: BreakGlassReview['endReason'];
  status_out: BreakGlassReview['status'];
  outcome_out: BreakGlassReview['outcome'];
  finding_code_out: string | null;
  reviewed_by_out: string | null;
  reviewed_at_ms: number | null;
  created_at_ms: number;
}

function toReview(row: ReviewRow): BreakGlassReview {
  return {
    id: row.id_out,
    grantTenantId: row.grant_tenant_id_out,
    grantId: row.grant_id_out,
    roleCode: row.role_code_out,
    purpose: row.purpose_out,
    granteePersonId: row.grantee_person_id_out,
    requestedBy: row.requested_by_out,
    approvedBy: row.approved_by_out,
    secondApproverId: row.second_approver_id_out,
    validFrom: iso(row.valid_from_ms),
    validTo: isoOrNull(row.valid_to_ms),
    endedAt: iso(row.ended_at_ms),
    endReason: row.end_reason_out,
    status: row.status_out,
    outcome: row.outcome_out,
    findingCode: row.finding_code_out,
    reviewedBy: row.reviewed_by_out,
    reviewedAt: isoOrNull(row.reviewed_at_ms),
    createdAt: iso(row.created_at_ms),
  };
}

const MS = (column: string) =>
  sql.raw(`(extract(epoch FROM v.${column}_out) * 1000)::float8 AS ${column}_ms`);

/** Reads reviews through the definer view (it checks the caller's HQ permission). */
async function readReviews(
  tx: ContextTransaction,
  filter: {
    readonly reviewId?: string;
    readonly afterId?: string;
    readonly status?: BreakGlassReviewStatus;
    readonly limit: number;
  },
): Promise<BreakGlassReview[]> {
  const result = await tx.execute<ReviewRow>(
    sql`SELECT v.id_out::text, v.grant_tenant_id_out::text, v.grant_id_out::text, v.role_code_out,
               v.purpose_out, v.grantee_person_id_out::text, v.requested_by_out::text,
               v.approved_by_out::text, v.second_approver_id_out::text,
               ${MS('valid_from')}, ${MS('valid_to')}, ${MS('ended_at')},
               v.end_reason_out, v.status_out, v.outcome_out, v.finding_code_out,
               v.reviewed_by_out::text, ${MS('reviewed_at')}, ${MS('created_at')}
          FROM core.break_glass_reviews_view(
                 ${filter.reviewId ?? null}::uuid, ${filter.afterId ?? null}::uuid,
                 ${filter.status ?? null}::text, ${filter.limit}::integer) v`,
  );
  return result.rows.map(toReview);
}

async function reread(db: Database, caller: StaffCaller, reviewId: string) {
  const [review] = await refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readReviews(tx, { reviewId, limit: 1 }),
    ),
  );
  if (review === undefined) throw new NotFoundException();
  return review;
}

/** A recorded or replayed review. */
export interface BreakGlassReviewOutcomeResult {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly review: BreakGlassReview;
}

/** Records the review as the caller (core.record_break_glass_review); the database checks who may. */
export async function recordBreakGlassReview(
  db: Database,
  request: StaffWriteRequest,
  reviewId: string,
  body: RecordBreakGlassReviewRequest,
): Promise<BreakGlassReviewOutcomeResult> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.break_glass_review' },
    async (tx) => {
      await tx.execute(
        sql`SELECT core.record_break_glass_review(${reviewId}::uuid, ${body.outcome},
                                                  ${body.findingCode ?? null})`,
      );
      return { id: reviewId, value: undefined };
    },
  );
  return { outcome, review: await reread(db, request.caller, resourceIdOf(outcome)) };
}

/** One review, or 404. */
export function readBreakGlassReview(
  db: Database,
  caller: StaffCaller,
  reviewId: string,
): Promise<BreakGlassReview> {
  return reread(db, caller, reviewId);
}

/** Reviews in id order (keyset pages, D19), optionally of one status. */
export function listBreakGlassReviews(
  db: Database,
  caller: StaffCaller,
  query: {
    readonly limit: number;
    readonly afterId?: string;
    readonly status?: BreakGlassReviewStatus;
  },
): Promise<BreakGlassReview[]> {
  return refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readReviews(tx, {
        limit: query.limit + 1,
        ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
      }),
    ),
  );
}
