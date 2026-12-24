import { NotFoundException } from '@nestjs/common';
import type {
  AppealGrounds,
  DecideAppealRequest,
  DecisionAppealPage,
  RejectionReason,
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
import {
  hqContext,
  type HqOfferWrite,
  type OfferStaffCaller,
  type StaffOffersOutcome,
} from './offer-access.js';
import { staffGateUnlessReplay } from './offer-gate.js';
import { idempotentStep, selectId } from './offer-steps.js';
import { staffViewIn } from './offer-views.js';

// HQ's decision appeals: the decision and the queue (Milestone 1 task 27;
// Q-16, Decisions 50; owner decision 2026-12-24).

/** The application of an appeal the caller's RLS shows, or 404. */
async function appealApplicationId(
  db: Database,
  context: TransactionContext,
  appealId: string,
): Promise<string> {
  const applicationId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ application_id: string }>(
      sql`SELECT p.application_id::text FROM admissions.decision_appeals p
           WHERE p.id = ${appealId}::uuid`,
    );
    return result.rows[0]?.application_id;
  });
  if (applicationId === undefined) throw new NotFoundException();
  return applicationId;
}

/** The audit action of an upheld appeal, read after the step. */
async function upheldAction(tx: ContextTransaction, appealId: string): Promise<string> {
  // An eligibility appeal's first approval is recorded, not decided.
  const result = await tx.execute<{ status: string }>(
    sql`SELECT p.status FROM admissions.decision_appeals p
         WHERE p.id = ${appealId}::uuid`,
  );
  return result.rows[0]?.status === 'first_upheld'
    ? 'admissions.appeal.first_upheld'
    : 'admissions.appeal.upheld';
}

/**
 * An HQ admissions officer upholds or dismisses an appeal (Q-16, Decisions
 * 50); the database refuses anyone who took an earlier decision on the
 * application. An upheld appeal passes the gate first. An appeal of a
 * not_eligible rejection needs two different officers (owner decision
 * 2026-12-24): the first is recorded, the second completes it and its
 * authorization is kept on the eligibility chain.
 */
export async function decideAppeal(
  db: Database,
  write: HqOfferWrite,
  appealId: string,
  body: DecideAppealRequest,
): Promise<StaffOffersOutcome> {
  const context = hqContext(write.caller);
  const uphold = body.decision === 'uphold';
  const applicationId = await appealApplicationId(db, context, appealId);
  const authorizationId = await staffGateUnlessReplay(
    db,
    context,
    { keyTenantId: HQ_TENANT_ID, personId: write.caller.personId },
    write.idempotency,
    applicationId,
    uphold,
  );
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action: uphold ? (tx) => upheldAction(tx, appealId) : 'admissions.appeal.dismissed',
      reasonCode: body.reasonCode,
    },
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.decide_appeal(${appealId}::uuid, ${uphold}, ${body.reasonCode},
                 ${authorizationId}::uuid)::text AS id`,
      ),
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'hq_officer', write.caller.personId, applicationId, null),
  );
  return { outcome, view };
}

/**
 * The open appeals, oldest first in keyset pages by the appeal id. Appeals
 * of the caller's own application are left out; one the caller may not
 * decide (an earlier decision of theirs) is listed, and its view leaves
 * `decide_appeal` out.
 */
export async function listDecisionAppeals(
  db: Database,
  caller: OfferStaffCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<DecisionAppealPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<{
      appeal_id: string;
      application_id: string;
      application_number: string;
      handling_tenant_id: string;
      rejection_reason_code: RejectionReason | 'conditions_not_met';
      grounds_code: AppealGrounds;
      filed_at: string | Date;
      first_upheld_by: string | null;
    }>(
      sql`SELECT p.id::text AS appeal_id, a.id::text AS application_id, a.application_number,
                 a.handling_tenant_id::text, d.reason_code AS rejection_reason_code,
                 p.grounds_code, p.filed_at, p.first_upheld_by::text
            FROM admissions.decision_appeals p
            JOIN admissions.applications a ON a.id = p.application_id
            JOIN admissions.application_decisions d ON d.id = p.decision_id
           WHERE p.status IN ('submitted', 'first_upheld')
             AND a.person_id <> ${caller.personId}::uuid
             ${query.afterId === undefined ? sql`` : sql`AND p.id > ${query.afterId}::uuid`}
           ORDER BY p.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        appealId: row.appeal_id,
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        rejectionReasonCode: row.rejection_reason_code,
        groundsCode: row.grounds_code,
        filedAt: iso(row.filed_at),
        firstUpheldBy: row.first_upheld_by,
      })),
      nextCursor:
        result.rows.length > query.limit && last !== undefined
          ? encodeIdCursor(last.appeal_id)
          : null,
    };
  });
}
