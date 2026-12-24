import type {
  EligibilityCheck,
  EligibilityDecision,
  EligibilityExceptionPage,
  EligibilityRule,
  EligibilityView,
  IdentityConfirmation,
  OfferBlocker,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  encodeIdCursor,
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import {
  allowedEligibilityActions,
  currentOutcome,
  type EligibilityViewer,
} from '../domain/eligibility-rules.js';
import {
  applicationFacts,
  hqContext,
  iso,
  tenantContext,
  type EligibilityCaller,
} from './eligibility-common.js';

// The reads of eligibility (Milestone 1 task 26; CMS-ADM-03, OPS-03), split
// from eligibility.ts, which holds the writes: one application's rule,
// findings, decisions and identity confirmations with the viewer's actions,
// the offer blockers, and HQ's queue of open exception requests.

/** The eligibility rule in force for the program version, or null when it has none. */
async function ruleInForce(
  tx: ContextTransaction,
  programVersionId: string,
): Promise<EligibilityRule | null> {
  const result = await tx.execute<{
    id: string;
    version_no: number;
    effective_from: string | Date;
    checks: EligibilityRule['checks'];
  }>(
    sql`SELECT r.id::text, r.version_no, r.effective_from::text AS effective_from, r.checks
          FROM admissions.eligibility_rule_in_force(${programVersionId}::uuid) r`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    versionNo: Number(row.version_no),
    effectiveFrom: String(row.effective_from).slice(0, 10),
    checks: row.checks.map((check) => ({
      code: check.code,
      kind: check.kind,
      evidence: check.evidence,
    })),
  };
}

/** The application's eligibility blockers of an offer (task 27 calls this in its own transaction). */
export async function readOfferBlockers(
  tx: ContextTransaction,
  applicationId: string,
): Promise<OfferBlocker[]> {
  const result = await tx.execute<{ blockers: OfferBlocker[] }>(
    sql`SELECT admissions.offer_blockers(${applicationId}::uuid) AS blockers`,
  );
  return result.rows[0]?.blockers ?? ['eligibility_not_positive', 'identity_not_confirmed'];
}

/** The application's recorded findings, oldest first. */
async function eligibilityChecks(
  tx: ContextTransaction,
  applicationId: string,
): Promise<EligibilityCheck[]> {
  const result = await tx.execute<{
    id: string;
    rule_version_id: string;
    check_code: string;
    finding: EligibilityCheck['finding'];
    method: EligibilityCheck['method'];
    document_id: string | null;
    recorded_by: string;
    created_at: string | Date;
  }>(
    sql`SELECT c.id::text, c.rule_version_id::text, c.check_code, c.finding, c.method,
               c.document_id::text, c.recorded_by::text, c.created_at
          FROM admissions.eligibility_checks c
         WHERE c.application_id = ${applicationId}::uuid
         ORDER BY c.created_at, c.id
         LIMIT 500`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    ruleVersionId: row.rule_version_id,
    checkCode: row.check_code,
    finding: row.finding,
    method: row.method,
    documentId: row.document_id,
    recordedBy: row.recorded_by,
    recordedAt: iso(row.created_at),
  }));
}

/** The application's eligibility decisions, in sequence. */
async function eligibilityDecisions(
  tx: ContextTransaction,
  applicationId: string,
): Promise<EligibilityDecision[]> {
  const result = await tx.execute<{
    id: string;
    sequence_no: number;
    rule_version_id: string;
    outcome: EligibilityDecision['outcome'];
    decided_by_kind: EligibilityDecision['decidedByKind'];
    decided_by: string;
    reason_code: EligibilityDecision['reasonCode'];
    program_authorization_id: string | null;
    created_at: string | Date;
  }>(
    sql`SELECT d.id::text, d.sequence_no, d.rule_version_id::text, d.outcome, d.decided_by_kind,
               d.decided_by::text, d.reason_code, d.program_authorization_id::text, d.created_at
          FROM admissions.eligibility_decisions d
         WHERE d.application_id = ${applicationId}::uuid
         ORDER BY d.sequence_no
         LIMIT 50`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    sequenceNo: Number(row.sequence_no),
    ruleVersionId: row.rule_version_id,
    outcome: row.outcome,
    decidedByKind: row.decided_by_kind,
    decidedBy: row.decided_by,
    reasonCode: row.reason_code,
    programAuthorizationId: row.program_authorization_id,
    createdAt: iso(row.created_at),
  }));
}

/** The application's identity confirmations, oldest first. */
async function identityConfirmationsOf(
  tx: ContextTransaction,
  applicationId: string,
): Promise<IdentityConfirmation[]> {
  const result = await tx.execute<{
    id: string;
    method: IdentityConfirmation['method'];
    result: IdentityConfirmation['result'];
    reason_code: IdentityConfirmation['reasonCode'];
    document_id: string | null;
    confirmed_by: string;
    created_at: string | Date;
  }>(
    sql`SELECT c.id::text, c.method, c.result, c.reason_code, c.document_id::text,
               c.confirmed_by::text, c.created_at
          FROM admissions.identity_confirmations c
         WHERE c.application_id = ${applicationId}::uuid
         ORDER BY c.created_at, c.id
         LIMIT 100`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    method: row.method,
    result: row.result,
    reasonCode: row.reason_code,
    documentId: row.document_id,
    confirmedBy: row.confirmed_by,
    createdAt: iso(row.created_at),
  }));
}

/** The application's eligibility as the viewer sees it, with the actions they may take. */
export async function viewIn(
  tx: ContextTransaction,
  viewer: EligibilityViewer,
  viewerId: string,
  applicationId: string,
  handlingTenantId: string | null,
): Promise<EligibilityView> {
  const application = await applicationFacts(tx, applicationId, handlingTenantId);
  const rule = await ruleInForce(tx, application.program_version_id);
  const checks = await eligibilityChecks(tx, applicationId);
  const decisionList = await eligibilityDecisions(tx, applicationId);
  const identityConfirmations = await identityConfirmationsOf(tx, applicationId);
  return {
    applicationId: application.id,
    applicationNumber: application.application_number,
    handlingTenantId: application.handling_tenant_id,
    applicationStatus: application.status,
    rule,
    outcome: currentOutcome(decisionList),
    checks,
    decisions: decisionList,
    identityConfirmations,
    offerBlockers: await readOfferBlockers(tx, applicationId),
    allowedActions: allowedEligibilityActions({
      viewer,
      viewerId,
      applicantId: application.person_id,
      status: application.status,
      hasRule: rule !== null,
      decisions: decisionList,
    }),
  };
}

/** The eligibility of one application the path's tenant handles (the counsellor). */
export async function readTenantEligibility(
  db: Database,
  caller: EligibilityCaller,
  tenantId: string,
  applicationId: string,
): Promise<EligibilityView> {
  return withTransactionContext(db, tenantContext(caller, tenantId), (tx) =>
    viewIn(tx, 'counsellor', caller.personId, applicationId, tenantId),
  );
}

/** The eligibility of one application, as the HQ admissions officer reads it. */
export async function readHqEligibility(
  db: Database,
  caller: EligibilityCaller,
  applicationId: string,
): Promise<EligibilityView> {
  return withTransactionContext(db, hqContext(caller), (tx) =>
    viewIn(tx, 'hq_officer', caller.personId, applicationId, null),
  );
}

/** One open exception request of the HQ queue. */
interface ExceptionRequestRow {
  request_id: string;
  application_id: string;
  application_number: string;
  handling_tenant_id: string;
  program_version_id: string;
  rule_version_id: string;
  rule_reason_code: EligibilityDecision['reasonCode'];
  request_reason_code:
    'borderline_result' | 'equivalent_experience' | 'alternative_evidence' | 'other_circumstances';
  requested_by: string;
  requested_at: string | Date;
  first_approved_by: string | null;
}

/** The open exception requests after the cursor (one more than a page), never the caller's own application. */
async function exceptionRequestRows(
  tx: ContextTransaction,
  caller: EligibilityCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<ExceptionRequestRow[]> {
  const result = await tx.execute<{
    request_id: string;
    application_id: string;
    application_number: string;
    handling_tenant_id: string;
    program_version_id: string;
    rule_version_id: string;
    rule_reason_code: EligibilityDecision['reasonCode'];
    request_reason_code:
      | 'borderline_result'
      | 'equivalent_experience'
      | 'alternative_evidence'
      | 'other_circumstances';
    requested_by: string;
    requested_at: string | Date;
    first_approved_by: string | null;
  }>(
    sql`SELECT d.id::text AS request_id, a.id::text AS application_id, a.application_number,
               a.handling_tenant_id::text, a.program_version_id::text,
               d.rule_version_id::text, p.reason_code AS rule_reason_code,
               d.reason_code AS request_reason_code, d.decided_by::text AS requested_by,
               d.created_at AS requested_at, f.decided_by::text AS first_approved_by
          FROM admissions.eligibility_decisions d
          JOIN admissions.applications a ON a.id = d.application_id
          JOIN admissions.eligibility_decisions p ON p.id = d.follows_decision_id
          LEFT JOIN admissions.eligibility_decisions f
            ON f.follows_decision_id = d.id AND f.outcome = 'exception_first_approval'
         WHERE d.outcome = 'exception_requested'
           AND a.status IN ('submitted', 'under_review', 'waitlisted')
           AND a.person_id <> ${caller.personId}::uuid
           AND NOT EXISTS (SELECT 1 FROM admissions.eligibility_decisions n
                            WHERE n.application_id = d.application_id
                              AND n.sequence_no > d.sequence_no
                              AND n.outcome <> 'exception_first_approval')
           ${query.afterId === undefined ? sql`` : sql`AND d.id > ${query.afterId}::uuid`}
         ORDER BY d.id
         LIMIT ${query.limit + 1}`,
  );
  return result.rows;
}

/**
 * The open exception requests (the latest decision of the application is
 * `exception_requested` or `exception_first_approval`), oldest first in
 * keyset pages by the request's id.
 * A request the caller made never reaches them as decidable, but is listed:
 * the view's actions leave `decide_exception` out.
 */
export async function listEligibilityExceptions(
  db: Database,
  caller: EligibilityCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<EligibilityExceptionPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = { rows: await exceptionRequestRows(tx, caller, query) };
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        programVersionId: row.program_version_id,
        ruleVersionId: row.rule_version_id,
        ruleReasonCode: row.rule_reason_code,
        requestReasonCode: row.request_reason_code,
        requestedBy: row.requested_by,
        requestedAt: iso(row.requested_at),
        firstApprovedBy: row.first_approved_by,
      })),
      nextCursor:
        result.rows.length > query.limit && last !== undefined
          ? encodeIdCursor(last.request_id)
          : null,
    };
  });
}
