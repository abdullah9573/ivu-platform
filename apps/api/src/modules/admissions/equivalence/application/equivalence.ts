import type {
  CreateCreditTransferRequest,
  CreditTransferCase,
  CreditTransferList,
  DecideCreditTransferRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { recordExternalCredits } from '../../../sis/index.js';
import {
  type TenantEquivalenceWrite,
  type HqEquivalenceWrite,
  tenantContext,
  hqContext,
  auditRoute,
  auditEquivalence,
  mapped,
  applicationFacts,
} from './equivalence-common.js';
import { listIn, caseIn } from './equivalence-views.js';

// The equivalence and transfer-credit workflow (Milestone 1 task 56; SRS
// CMS-ADM-06, HEF-02; milestone Decisions 21; migration 20261226100300;
// decision log 2026-12-24).
//
// Every write is one definer of fn_admissions_equivalence, which checks the
// caller's permission again in the database and keeps the walls: only HQ
// equivalence approvers decide, two different ones approve, never the
// requester; between two credit frameworks only an approved mapping
// applies; the awarded credits are the target course's; the history is
// append-only. A foreign-credential finding of task 26 is routed here by a
// trigger, and its completed decision becomes the check's finding, which
// task 26's rule then evaluates. No AI reads or decides anything here
// (AGENTS.md section 4).

/**
 * The counsellor asks for transfer credit or prior-learning recognition
 * (CMS-ADM-06) against one course of the application's program version,
 * with its evidence; idempotent, audited.
 */
export async function createCreditTransferRequest(
  db: Database,
  write: TenantEquivalenceWrite,
  applicationId: string,
  body: CreateCreditTransferRequest,
): Promise<{ readonly outcome: IdempotentOutcome<string>; readonly list: CreditTransferList }> {
  const { caller, tenantId } = write;
  const context = tenantContext(caller, tenantId);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // The path's tenant must be the handling tenant (404 otherwise).
        await applicationFacts(tx, applicationId, tenantId);
        const result = await tx.execute<{ id: string }>(
          sql`SELECT admissions.request_credit_transfer(${applicationId}::uuid, ${body.kind},
                   ${body.targetCourseVersionId}::uuid, ${body.sourceInstitution},
                   ${body.sourceCourseCode}, ${body.sourceCourseTitle},
                   ${body.sourceCreditsX100}::integer, ${body.sourceCreditType}, ${body.method},
                   ${body.documentId}::uuid)::text AS id`,
        );
        const id = result.rows[0]!.id;
        await auditEquivalence(tx, {
          tenantId,
          personId: caller.personId,
          action: 'admissions.credit_transfer.requested',
          requestId: id,
          route: auditRoute(write.idempotency),
          reasonCode: body.kind,
        });
        return {
          result: {
            statusCode: 201,
            resourceType: 'admissions.credit_transfer_request',
            resourceId: id,
          },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  const list = await withTransactionContext(db, context, (tx) =>
    listIn(tx, applicationId, tenantId),
  );
  return { outcome, list };
}

/**
 * An HQ equivalence approver approves or refuses a request (HEF-02), never
 * their own request. An approval needs two different approvers: the first
 * is recorded as `first_approval`, the second completes it; the database
 * chooses the step, refuses the same approver twice and checks the reason
 * and the mapping. The completed decision of a foreign credential becomes
 * its eligibility finding (CMS-ADM-06).
 */
export async function decideCreditTransfer(
  db: Database,
  write: HqEquivalenceWrite,
  requestId: string,
  body: DecideCreditTransferRequest,
): Promise<{ readonly outcome: IdempotentOutcome<string>; readonly view: CreditTransferCase }> {
  const { caller } = write;
  const context = hqContext(caller);
  const approve = body.decision === 'approve';
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const decided = await tx.execute<{ id: string }>(
          sql`SELECT admissions.decide_credit_transfer(${requestId}::uuid, ${approve},
                   ${body.reasonCode}, ${body.mappingId}::uuid)::text AS id`,
        );
        // A later statement sees the decision the definer wrote.
        const result = await tx.execute<{ id: string; outcome: string }>(
          sql`SELECT d.id::text, d.outcome FROM admissions.credit_transfer_decisions d
               WHERE d.id = ${decided.rows[0]!.id}::uuid`,
        );
        const row = result.rows[0]!;
        await auditEquivalence(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action:
            row.outcome === 'first_approval'
              ? 'admissions.credit_transfer.first_approval_given'
              : row.outcome === 'approved'
                ? 'admissions.credit_transfer.approved'
                : 'admissions.credit_transfer.refused',
          requestId,
          route: auditRoute(write.idempotency),
          reasonCode: body.reasonCode,
        });
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.credit_transfer_request',
            resourceId: requestId,
          },
          value: row.id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  const view = await withTransactionContext(db, context, (tx) => caseIn(tx, caller, requestId));
  // A completed approval of an enrolled student's application joins the
  // academic record at once (task 29, HEF-02), in sis's own transaction
  // (D9); it never fails this answer, and the worker's repair catches a miss.
  if (view.request.status === 'approved') {
    await recordExternalCredits(db, context, view.request.applicationId);
  }
  return { outcome, view };
}
