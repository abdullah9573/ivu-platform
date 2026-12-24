import { NotFoundException } from '@nestjs/common';
import type {
  ConditionWaiverPage,
  ConditionWaiverRequestReason,
  DecideConditionWaiverRequest,
  OfferConditionCode,
  RequestConditionWaiverRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { iso } from '../../shared/application/admissions-common.js';
import type { WaiverStepFacts } from '../domain/waiver-rules.js';
import {
  hqContext,
  type HqOfferWrite,
  type OfferStaffCaller,
  type StaffOffersOutcome,
  type TenantOfferWrite,
} from './offer-access.js';
import { enrollWhenReady, staffGateUnlessReplay } from './offer-gate.js';
import { assertConditionOf, counsellorStep, idempotentStep, selectId } from './offer-steps.js';
import { staffViewIn } from './offer-views.js';

// Condition waivers (Milestone 1 task 27b; CMS-ADM-03; Decisions 55; owner
// decision 2026-12-24): the counsellor's request, HQ's two-person decision
// and HQ's queue.

/**
 * The audit target of every waiver step: the waiver (its request step's
 * id), which names the offer, the condition and the application.
 */
const WAIVER_AUDIT_TARGET = 'admissions.condition_waiver';

/** The audit action of a waiver step. */
const WAIVER_STEP_ACTIONS: Readonly<Record<WaiverStepFacts['step'], string>> = {
  requested: 'admissions.condition_waiver.requested',
  first_approval: 'admissions.condition_waiver.first_approved',
  approved: 'admissions.condition_waiver.approved',
  refused: 'admissions.condition_waiver.refused',
};

/**
 * The counsellor of the handling tenant asks HQ to waive one pending
 * condition, with a reason code (CMS-ADM-03 "route exceptions to authorized
 * officer"; Decisions 55). The counsellor never approves one.
 */
export async function requestConditionWaiver(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  conditionId: string,
  body: RequestConditionWaiverRequest,
): Promise<StaffOffersOutcome> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.condition_waiver.requested',
    body.reasonCode,
    async (tx) => {
      await assertConditionOf(tx, applicationId, offerId, conditionId);
      return selectId(
        tx,
        sql`SELECT admissions.request_condition_waiver(${conditionId}::uuid,
                 ${body.reasonCode})::text AS id`,
      );
    },
    undefined,
    // The waiver names its offer and condition (27b row: audited with the
    // offer, the condition and the reason code).
    (waiverId) => ({ type: WAIVER_AUDIT_TARGET, id: waiverId }),
  );
}

/** The application of a waiver request the caller's RLS shows, or 404. */
async function waiverApplicationId(
  db: Database,
  context: TransactionContext,
  waiverId: string,
): Promise<string> {
  const applicationId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ application_id: string }>(
      sql`SELECT d.application_id::text FROM admissions.condition_waiver_decisions d
           WHERE d.id = ${waiverId}::uuid AND d.step = 'requested'`,
    );
    return result.rows[0]?.application_id;
  });
  if (applicationId === undefined) throw new NotFoundException();
  return applicationId;
}

/** The audit action of the waiver step the definer just wrote. */
async function waiverStepAction(tx: ContextTransaction, stepId: string | undefined) {
  const result = await tx.execute<{ step: WaiverStepFacts['step'] }>(
    sql`SELECT d.step FROM admissions.condition_waiver_decisions d
         WHERE d.id = ${stepId ?? null}::uuid`,
  );
  const step = result.rows[0]?.step;
  if (step === undefined) throw new Error('admissions.step_result_invalid');
  return WAIVER_STEP_ACTIONS[step];
}

/**
 * An HQ admissions officer approves or refuses a condition waiver (owner
 * decision 2026-12-24, as for eligibility exceptions): the first approval is
 * recorded, a second, different officer completes it; never the requester or
 * the applicant (the database refuses them). An approval passes the gate
 * first and the completing step keeps its authorization (REG-02). Once the
 * waiver is approved the student record follows when the offer is accepted
 * and nothing else waits (task 28), also on a replay.
 */
export async function decideConditionWaiver(
  db: Database,
  write: HqOfferWrite,
  waiverId: string,
  body: DecideConditionWaiverRequest,
): Promise<StaffOffersOutcome> {
  const context = hqContext(write.caller);
  const approve = body.decision === 'approve';
  const applicationId = await waiverApplicationId(db, context, waiverId);
  const authorizationId = await staffGateUnlessReplay(
    db,
    context,
    { keyTenantId: HQ_TENANT_ID, personId: write.caller.personId },
    write.idempotency,
    applicationId,
    approve,
  );
  let stepId: string | undefined;
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action: (tx) => waiverStepAction(tx, stepId),
      reasonCode: body.reasonCode,
      auditTarget: () => ({ type: WAIVER_AUDIT_TARGET, id: waiverId }),
    },
    async (tx) => {
      stepId = await selectId(
        tx,
        sql`SELECT admissions.decide_condition_waiver(${waiverId}::uuid, ${approve},
                 ${body.reasonCode}, ${authorizationId}::uuid)::text AS id`,
      );
      return stepId;
    },
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'hq_officer', write.caller.personId, applicationId, null),
  );
  if (
    view.conditionWaivers.some((waiver) => waiver.id === waiverId && waiver.status === 'approved')
  ) {
    await enrollWhenReady(db, context, write.caller.personId, applicationId);
  }
  return { outcome, view };
}

/** One row of HQ's waiver queue. */
interface WaiverQueueRow extends Record<string, unknown> {
  waiver_id: string;
  application_id: string;
  application_number: string;
  handling_tenant_id: string;
  offer_id: string;
  condition_id: string;
  condition_code: OfferConditionCode;
  reason_code: ConditionWaiverRequestReason;
  requested_at: string | Date;
  requested_by: string;
  first_approved_by: string | null;
}

/**
 * The open condition waivers, oldest first in keyset pages by the waiver
 * id: requested or first approved, with the condition still pending and the
 * offer live. Waivers on the caller's own application are left out; one the
 * caller may not decide (their own request or first approval) is listed,
 * and its case view leaves `decide_condition_waiver` out.
 */
export async function listConditionWaivers(
  db: Database,
  caller: OfferStaffCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<ConditionWaiverPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<WaiverQueueRow>(
      sql`SELECT r.id::text AS waiver_id, a.id::text AS application_id, a.application_number,
                 a.handling_tenant_id::text, o.id::text AS offer_id,
                 c.id::text AS condition_id, c.code AS condition_code, r.reason_code,
                 r.created_at AS requested_at, r.decided_by::text AS requested_by,
                 f.decided_by::text AS first_approved_by
            FROM admissions.condition_waiver_decisions r
            JOIN admissions.offer_conditions c ON c.id = r.condition_id
            JOIN admissions.offers o ON o.id = c.offer_id
            JOIN admissions.applications a ON a.id = r.application_id
            LEFT JOIN admissions.condition_waiver_decisions f
                   ON f.condition_id = r.condition_id AND f.step = 'first_approval'
           WHERE r.step = 'requested'
             AND NOT EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions e
                              WHERE e.condition_id = r.condition_id
                                AND e.step IN ('approved', 'refused'))
             AND c.status = 'pending'
             AND (o.status = 'accepted' OR (o.status = 'issued' AND o.expires_at > now()))
             AND a.status <> 'withdrawn'
             AND a.person_id <> ${caller.personId}::uuid
             ${query.afterId === undefined ? sql`` : sql`AND r.id > ${query.afterId}::uuid`}
           ORDER BY r.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        waiverId: row.waiver_id,
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        offerId: row.offer_id,
        conditionId: row.condition_id,
        conditionCode: row.condition_code,
        requestReasonCode: row.reason_code,
        requestedAt: iso(row.requested_at),
        requestedBy: row.requested_by,
        firstApprovedBy: row.first_approved_by,
      })),
      nextCursor:
        result.rows.length > query.limit && last !== undefined
          ? encodeIdCursor(last.waiver_id)
          : null,
    };
  });
}
