import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  ApplicationStatus,
  ConfirmIdentityRequest,
  DecideEligibilityExceptionRequest,
  EligibilityCheck,
  EligibilityDecision,
  EligibilityExceptionPage,
  EligibilityRule,
  EligibilityView,
  FileDownload,
  IdentityConfirmation,
  OfferBlocker,
  RecordEligibilityCheckRequest,
  RequestEligibilityExceptionRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { checkEnrollmentGate } from '../../../compliance/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import {
  allowedEligibilityActions,
  currentOutcome,
  type EligibilityViewer,
} from '../domain/eligibility-rules.js';
import { eligibilityProblem } from './eligibility-errors.js';

// Eligibility decisions (Milestone 1 task 26; SRS CMS-ADM-02, CMS-ADM-03,
// CMS-ADM-06, OPS-03; milestone Q-16, Decisions 17, 21, 51; migration
// 20261224110300; decision log 2026-12-24).
//
// Every write is one definer of fn_admissions_eligibility, which checks the
// caller's permission again in the database and keeps the walls: the rule's
// outcome is computed there from the counsellor's findings (nobody sends an
// outcome), `not_eligible` is never overridden locally, an exception is
// decided only by the HQ admissions officer and never by its requester, and
// the decision chain is append-only. The enrollment gate (task 16) runs
// before every step that can make a positive decision, in its own
// transactions (D9), and the decision keeps the authorization it allowed.
// No AI reads or decides anything here (AGENTS.md section 4).

/** A staff member and their server-side scope (loadCallerAccess). */
export interface EligibilityCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a counsellor's write needs from the request, all from the server side. */
export interface TenantEligibilityWrite {
  readonly caller: EligibilityCaller;
  /** The handling tenant the route names. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** What an HQ officer's write needs from the request, all from the server side. */
export interface HqEligibilityWrite {
  readonly caller: EligibilityCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the eligibility as it now stands. */
export interface EligibilityOutcomeView {
  readonly outcome: IdempotentOutcome<string>;
  readonly eligibility: EligibilityView;
}

/** How long a staff download link lives (the files module's window, D11). */
const DOWNLOAD_WINDOW_SECONDS = 60;

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** The counsellor's transaction: the path's tenant only (TEN-01). */
function tenantContext(caller: EligibilityCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ officer's transaction: the caller's whole scope, so an HQ role that
 * inherits down reads every franchise's applications (as HQ's reassignment
 * does, task 24); the definers check HQ itself is in it.
 */
function hqContext(caller: EligibilityCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

async function auditEligibility(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly applicationId: string;
    readonly route: string;
    readonly reasonCode?: string;
    readonly category?: 'api_activity' | 'data_access';
    /** A download names the document it served (security review of task 26). */
    readonly documentId?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: input.category ?? 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target:
      input.documentId === undefined
        ? { type: 'admissions.application', id: input.applicationId }
        : { type: 'admissions.application_document', id: input.documentId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw eligibilityProblem(error);
  }
}

// ---------------------------------------------------------------------------
// The read view
// ---------------------------------------------------------------------------

interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
  program_version_id: string;
  status: ApplicationStatus;
}

/** The submitted application as the caller's RLS shows it, or 404. */
async function applicationFacts(
  tx: ContextTransaction,
  applicationId: string,
  handlingTenantId: string | null,
): Promise<ApplicationFacts> {
  const result = await tx.execute<ApplicationFacts>(
    sql`SELECT a.id::text, a.application_number, a.person_id::text,
               a.handling_tenant_id::text, a.program_version_id::text, a.status
          FROM admissions.applications a
         WHERE a.id = ${applicationId}::uuid AND a.submitted_at IS NOT NULL
           AND a.status <> 'withdrawn'
           ${handlingTenantId === null ? sql`` : sql`AND a.handling_tenant_id = ${handlingTenantId}::uuid`}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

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

async function viewIn(
  tx: ContextTransaction,
  viewer: EligibilityViewer,
  viewerId: string,
  applicationId: string,
  handlingTenantId: string | null,
): Promise<EligibilityView> {
  const application = await applicationFacts(tx, applicationId, handlingTenantId);
  const rule = await ruleInForce(tx, application.program_version_id);
  const checks = await tx.execute<{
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
  const decisions = await tx.execute<{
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
  const confirmations = await tx.execute<{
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
  const decisionList: EligibilityDecision[] = decisions.rows.map((row) => ({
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
  return {
    applicationId: application.id,
    applicationNumber: application.application_number,
    handlingTenantId: application.handling_tenant_id,
    applicationStatus: application.status,
    rule,
    outcome: currentOutcome(decisionList),
    checks: checks.rows.map((row) => ({
      id: row.id,
      ruleVersionId: row.rule_version_id,
      checkCode: row.check_code,
      finding: row.finding,
      method: row.method,
      documentId: row.document_id,
      recordedBy: row.recorded_by,
      recordedAt: iso(row.created_at),
    })),
    decisions: decisionList,
    identityConfirmations: confirmations.rows.map((row) => ({
      id: row.id,
      method: row.method,
      result: row.result,
      reasonCode: row.reason_code,
      documentId: row.document_id,
      confirmedBy: row.confirmed_by,
      createdAt: iso(row.created_at),
    })),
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

// ---------------------------------------------------------------------------
// The enrollment gate (task 16)
// ---------------------------------------------------------------------------

/**
 * The gate for the application's program in its market, by its handling
 * tenant (REG-01, REG-02, HEF-01; no override, OPS-03), before a step that
 * can decide positively. A refusal is audited by the gate and answers 409
 * with the gate's code (staff may know why their own sale is closed).
 */
async function gateAuthorization(
  db: Database,
  context: TransactionContext,
  caller: EligibilityCaller,
  applicationId: string,
): Promise<string> {
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      handling_tenant_id: string;
      program_version_id: string;
      country_code: string;
      delivery_mode: 'online' | 'support_centre' | 'hybrid';
    }>(
      sql`SELECT f.handling_tenant_id::text, f.program_version_id::text, f.country_code,
                 f.delivery_mode
            FROM admissions.eligibility_gate_facts(${applicationId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: caller.personId } },
    catalogGateRequest({
      tenantId: facts.handling_tenant_id,
      programVersionId: facts.program_version_id,
      countryCode: facts.country_code,
      deliveryMode: facts.delivery_mode,
    }),
  );
  if (!decision.allowed) throw new ConflictException({ code: decision.reasonCode });
  return decision.programAuthorizationId;
}

/** Whether this idempotency key was already used: a replay is answered from it, without the gate. */
async function isReplay(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  caller: EligibilityCaller,
  idempotency: IdempotencyRequest,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM admissions.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${caller.personId}::uuid
                            AND k.key = ${idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}

// ---------------------------------------------------------------------------
// Counsellor writes
// ---------------------------------------------------------------------------

/** Runs one counsellor step idempotently, audits it and re-reads the view. */
async function counsellorStep(
  db: Database,
  write: TenantEligibilityWrite,
  applicationId: string,
  action: string,
  reasonCode: string | undefined,
  step: (tx: ContextTransaction) => Promise<string>,
  context: TransactionContext = tenantContext(write.caller, write.tenantId),
): Promise<EligibilityOutcomeView> {
  const { caller, tenantId } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // The path's tenant must be the handling tenant (404 otherwise).
        await applicationFacts(tx, applicationId, tenantId);
        const id = await step(tx);
        await auditEligibility(tx, {
          tenantId,
          personId: caller.personId,
          action,
          applicationId,
          route: auditRoute(write.idempotency),
          ...(reasonCode === undefined ? {} : { reasonCode }),
        });
        return {
          result: { statusCode: 200, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  const eligibility = await withTransactionContext(db, context, (tx) =>
    viewIn(tx, 'counsellor', caller.personId, applicationId, tenantId),
  );
  return { outcome, eligibility };
}

/** The counsellor records one finding for one check of the rule in force (CMS-ADM-02/03). */
export async function recordEligibilityCheck(
  db: Database,
  write: TenantEligibilityWrite,
  applicationId: string,
  body: RecordEligibilityCheckRequest,
): Promise<EligibilityOutcomeView> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.eligibility.check_recorded',
    body.method,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT admissions.record_eligibility_check(${applicationId}::uuid, ${body.checkCode},
                 ${body.finding}, ${body.method}, ${body.documentId}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
}

/**
 * The rule decides (CMS-ADM-03): the gate first (its authorization is kept
 * with an eligible outcome), then admissions.evaluate_eligibility()
 * computes the outcome from the findings in the database.
 */
export async function evaluateEligibility(
  db: Database,
  write: TenantEligibilityWrite,
  applicationId: string,
): Promise<EligibilityOutcomeView> {
  const context = tenantContext(write.caller, write.tenantId);
  // A replay is answered from its key below, without a second gate check.
  const replay = await isReplay(db, context, write.tenantId, write.caller, write.idempotency);
  const authorizationId = replay
    ? null
    : await gateAuthorization(db, context, write.caller, applicationId);
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.eligibility.evaluated',
    undefined,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT admissions.evaluate_eligibility(${applicationId}::uuid,
                 ${authorizationId}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
    context,
  );
}

/** After the rule's not_eligible, the counsellor asks the HQ officer for an exception (Q-16). */
export async function requestEligibilityException(
  db: Database,
  write: TenantEligibilityWrite,
  applicationId: string,
  body: RequestEligibilityExceptionRequest,
): Promise<EligibilityOutcomeView> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.eligibility.exception_requested',
    body.reasonCode,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT admissions.request_eligibility_exception(${applicationId}::uuid,
                 ${body.reasonCode})::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
}

// ---------------------------------------------------------------------------
// HQ writes
// ---------------------------------------------------------------------------

async function hqStep(
  db: Database,
  write: HqEligibilityWrite,
  applicationId: string,
  action: string,
  reasonCode: string,
  step: (tx: ContextTransaction) => Promise<string>,
): Promise<EligibilityOutcomeView> {
  const { caller } = write;
  const context = hqContext(caller);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const id = await step(tx);
        await auditEligibility(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action,
          applicationId,
          route: auditRoute(write.idempotency),
          reasonCode,
        });
        return {
          result: { statusCode: 200, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  const eligibility = await withTransactionContext(db, context, (tx) =>
    viewIn(tx, 'hq_officer', caller.personId, applicationId, null),
  );
  return { outcome, eligibility };
}

/**
 * An HQ admissions officer approves or refuses an open exception request
 * (Q-16), never their own. An approval needs two different officers (owner
 * decision 2026-12-24): the first is recorded as `exception_first_approval`,
 * the second completes it; the database chooses the step and refuses the
 * same officer twice. Every approval passes the gate first; the completed
 * one keeps its authorization.
 */
export async function decideEligibilityException(
  db: Database,
  write: HqEligibilityWrite,
  applicationId: string,
  body: DecideEligibilityExceptionRequest,
): Promise<EligibilityOutcomeView> {
  const context = hqContext(write.caller);
  const approve = body.decision === 'approve';
  const replay = await isReplay(db, context, HQ_TENANT_ID, write.caller, write.idempotency);
  const authorizationId =
    approve && !replay ? await gateAuthorization(db, context, write.caller, applicationId) : null;
  return hqStep(
    db,
    write,
    applicationId,
    approve
      ? 'admissions.eligibility.exception_approval_given'
      : 'admissions.eligibility.exception_refused',
    body.reasonCode,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT admissions.decide_eligibility_exception(${applicationId}::uuid, ${approve},
                 ${body.reasonCode}, ${authorizationId}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
}

/** The HQ admissions officer records an identity confirmation with its method (Decisions 51). */
export async function confirmApplicantIdentity(
  db: Database,
  write: HqEligibilityWrite,
  applicationId: string,
  body: ConfirmIdentityRequest,
): Promise<EligibilityOutcomeView> {
  return hqStep(
    db,
    write,
    applicationId,
    body.result === 'confirmed'
      ? 'admissions.identity.confirmed'
      : 'admissions.identity.not_confirmed',
    body.method,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT admissions.confirm_applicant_identity(${applicationId}::uuid, ${body.method},
                 ${body.result}, ${body.reasonCode}, ${body.documentId}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
}

// ---------------------------------------------------------------------------
// The HQ queue of open exception requests
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Staff document downloads (CMS-ADM-02; Decisions 51)
// ---------------------------------------------------------------------------

/**
 * A presigned GET of one document of an application, for the counsellor of
 * the handling tenant (`tenantId`, academic evidence) or the HQ officer
 * (`tenantId` null; an identity document only through its step-up route and
 * with `admissions.identity.confirm`, checked by the database). The database
 * answers the object only when the file is the applicant's own clean upload
 * of the document's purpose; the read is audited before the link exists
 * (SEC-07), on the handling tenant's or HQ's stream.
 */
export async function issueStaffDocumentDownload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: EligibilityCaller;
    readonly tenantId: string | null;
    readonly applicationId: string;
    readonly documentId: string;
    /**
     * What the route serves: academic evidence, or (the HQ route with a
     * fresh step-up) an identity document; any other kind answers 404.
     */
    readonly expect: 'evidence' | 'identity';
    readonly route: string;
  },
): Promise<FileDownload> {
  const { caller, tenantId, applicationId, documentId } = input;
  const context = tenantId === null ? hqContext(caller) : tenantContext(caller, tenantId);
  const file = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      if (tenantId !== null) await applicationFacts(tx, applicationId, tenantId);
      const result = await tx.execute<{
        file_id: string;
        object_key: string;
        version_id: string;
        content_type: string;
        kind: string;
      }>(
        sql`SELECT f.file_id::text, f.object_key, f.version_id, f.content_type, f.kind
              FROM admissions.staff_document_file(${applicationId}::uuid, ${documentId}::uuid) f`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      // An identity document is served only by its own route, which needs a
      // fresh step-up (security review of task 26); evidence never by it.
      if ((row.kind === 'id') !== (input.expect === 'identity')) throw new NotFoundException();
      await auditEligibility(tx, {
        tenantId: tenantId ?? HQ_TENANT_ID,
        personId: caller.personId,
        action: 'admissions.application_document.download_issued',
        applicationId,
        route: input.route,
        reasonCode: row.kind === 'id' ? 'identity_document' : 'academic_evidence',
        category: 'data_access',
        documentId,
      });
      return row;
    }),
  );
  const extension =
    file.content_type === 'application/pdf'
      ? 'pdf'
      : file.content_type === 'image/png'
        ? 'png'
        : 'jpg';
  const get = await storage.presignDownload({
    key: file.object_key,
    versionId: file.version_id,
    contentType: file.content_type,
    fileName: `${file.file_id}.${extension}`,
    expiresInSeconds: DOWNLOAD_WINDOW_SECONDS,
  });
  return { url: get.url, expiresAt: get.expiresAt.toISOString() };
}
