import { NotFoundException } from '@nestjs/common';
import type {
  ApplicationStatus,
  CreateCreditTransferRequest,
  CreditTransferCase,
  CreditTransferDecision,
  CreditTransferKind,
  CreditTransferList,
  CreditTransferPage,
  CreditTransferRequest,
  CreditTransferSibling,
  CreditTransferStatus,
  DecideCreditTransferRequest,
  EquivalenceMapping,
  FileDownload,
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
import type { ObjectStorage } from '../../../files/index.js';
import { recordExternalCredits } from '../../../sis/index.js';
import { allowedCreditTransferActions, creditTransferStatus } from '../domain/equivalence-rules.js';
import { equivalenceProblem } from './equivalence-errors.js';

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

/** A staff member and their server-side scope (loadCallerAccess). */
export interface EquivalenceCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a counsellor's write needs from the request, all from the server side. */
export interface TenantEquivalenceWrite {
  readonly caller: EquivalenceCaller;
  /** The handling tenant the route names. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** What an HQ approver's write needs from the request, all from the server side. */
export interface HqEquivalenceWrite {
  readonly caller: EquivalenceCaller;
  readonly idempotency: IdempotencyRequest;
}

/** How long a download link lives (the files module's window, D11). */
const DOWNLOAD_WINDOW_SECONDS = 60;

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** The counsellor's transaction: the path's tenant only (TEN-01). */
function tenantContext(caller: EquivalenceCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ approver's transaction: the caller's whole scope, so an HQ role
 * that inherits down reads every franchise's applications (as the HQ
 * eligibility officer does, task 26); the definers check HQ itself is in it.
 */
function hqContext(caller: EquivalenceCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function isoDate(value: unknown): string {
  return String(value).slice(0, 10);
}

function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

async function auditEquivalence(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly requestId: string;
    readonly route: string;
    readonly reasonCode?: string;
    readonly category?: 'api_activity' | 'data_access';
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
    target: { type: 'admissions.credit_transfer_request', id: input.requestId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw equivalenceProblem(error);
  }
}

// ---------------------------------------------------------------------------
// The read views
// ---------------------------------------------------------------------------

interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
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
               a.handling_tenant_id::text, a.status
          FROM admissions.applications a
         WHERE a.id = ${applicationId}::uuid AND a.submitted_at IS NOT NULL
           AND a.status <> 'withdrawn'
           ${handlingTenantId === null ? sql`` : sql`AND a.handling_tenant_id = ${handlingTenantId}::uuid`}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

interface RequestRow extends Record<string, unknown> {
  id: string;
  application_id: string;
  kind: CreditTransferKind;
  eligibility_check_id: string | null;
  check_code: string | null;
  target_course_version_id: string | null;
  course_id: string | null;
  course_code: string | null;
  course_title: string | null;
  course_credits_x100: number | null;
  course_credit_type: string | null;
  source_institution: string | null;
  source_course_code: string | null;
  source_course_title: string | null;
  source_credits_x100: number | null;
  source_credit_type: string | null;
  method: CreditTransferRequest['method'];
  document_id: string | null;
  requested_by: string;
  created_at: string | Date;
}

/** The requests the caller's RLS shows (one application's, or one by id), with their decisions. */
async function requestsIn(
  tx: ContextTransaction,
  filter: { readonly applicationId: string } | { readonly requestId: string },
): Promise<CreditTransferRequest[]> {
  const where =
    'applicationId' in filter
      ? sql`r.application_id = ${filter.applicationId}::uuid`
      : sql`r.id = ${filter.requestId}::uuid`;
  const requests = await tx.execute<RequestRow>(
    sql`SELECT r.id::text, r.application_id::text, r.kind, r.eligibility_check_id::text,
               r.check_code, r.target_course_version_id::text, c.course_id::text,
               c.code AS course_code, c.title AS course_title,
               c.credits_x100 AS course_credits_x100, c.credit_type AS course_credit_type,
               r.source_institution, r.source_course_code, r.source_course_title,
               r.source_credits_x100, r.source_credit_type, r.method, r.document_id::text,
               r.requested_by::text, r.created_at
          FROM admissions.credit_transfer_requests r
          LEFT JOIN LATERAL admissions.credit_transfer_course(r.target_course_version_id) c
            ON true
         WHERE ${where}
         ORDER BY r.created_at, r.id
         LIMIT 100`,
  );
  if (requests.rows.length === 0) return [];
  const ids = requests.rows.map((row) => row.id);
  const decisions = await tx.execute<{
    id: string;
    request_id: string;
    sequence_no: number;
    outcome: CreditTransferDecision['outcome'];
    decided_by: string;
    reason_code: CreditTransferDecision['reasonCode'];
    mapping_id: string | null;
    awarded_credits_x100: number | null;
    awarded_credit_type: string | null;
    created_at: string | Date;
  }>(
    sql`SELECT d.id::text, d.request_id::text, d.sequence_no, d.outcome, d.decided_by::text,
               d.reason_code, d.mapping_id::text, d.awarded_credits_x100,
               d.awarded_credit_type, d.created_at
          FROM admissions.credit_transfer_decisions d
         WHERE d.request_id = ANY (${`{${ids.join(',')}}`}::uuid[])
         ORDER BY d.request_id, d.sequence_no`,
  );
  return requests.rows.map((row) => {
    const own: CreditTransferDecision[] = decisions.rows
      .filter((decision) => decision.request_id === row.id)
      .map((decision) => ({
        id: decision.id,
        sequenceNo: Number(decision.sequence_no),
        outcome: decision.outcome,
        decidedBy: decision.decided_by,
        reasonCode: decision.reason_code,
        mappingId: decision.mapping_id,
        awardedCreditsX100:
          decision.awarded_credits_x100 === null ? null : Number(decision.awarded_credits_x100),
        awardedCreditType: decision.awarded_credit_type,
        createdAt: iso(decision.created_at),
      }));
    return {
      id: row.id,
      applicationId: row.application_id,
      kind: row.kind,
      status: creditTransferStatus(own),
      eligibilityCheckId: row.eligibility_check_id,
      checkCode: row.check_code,
      target:
        row.target_course_version_id === null || row.course_id === null
          ? null
          : {
              courseVersionId: row.target_course_version_id,
              courseId: row.course_id,
              code: row.course_code ?? '',
              title: row.course_title ?? '',
              creditsX100: Number(row.course_credits_x100),
              creditType: row.course_credit_type ?? '',
            },
      sourceInstitution: row.source_institution,
      sourceCourseCode: row.source_course_code,
      sourceCourseTitle: row.source_course_title,
      sourceCreditsX100: row.source_credits_x100 === null ? null : Number(row.source_credits_x100),
      sourceCreditType: row.source_credit_type,
      method: row.method,
      documentId: row.document_id,
      requestedBy: row.requested_by,
      requestedAt: iso(row.created_at),
      decisions: own,
    };
  });
}

async function listIn(
  tx: ContextTransaction,
  applicationId: string,
  tenantId: string,
): Promise<CreditTransferList> {
  const application = await applicationFacts(tx, applicationId, tenantId);
  return {
    applicationId: application.id,
    applicationStatus: application.status,
    items: await requestsIn(tx, { applicationId }),
  };
}

/** The credit-transfer requests of one application the path's tenant handles (the counsellor). */
export async function listTenantCreditTransfers(
  db: Database,
  caller: EquivalenceCaller,
  tenantId: string,
  applicationId: string,
): Promise<CreditTransferList> {
  return withTransactionContext(db, tenantContext(caller, tenantId), (tx) =>
    listIn(tx, applicationId, tenantId),
  );
}

async function mappingsFor(
  tx: ContextTransaction,
  request: CreditTransferRequest,
): Promise<EquivalenceMapping[]> {
  if (request.kind !== 'transfer_credit' || request.target === null) return [];
  const result = await tx.execute<{
    id: string;
    source_institution: string;
    source_course_code: string;
    source_credit_type: string;
    framework_version_no: number;
    min_source_credits_x100: number;
    target_course_id: string;
    valid_from: string | Date;
    valid_to: string | Date | null;
  }>(
    sql`SELECT m.id::text, m.source_institution, m.source_course_code, m.source_credit_type,
               m.framework_version_no, m.min_source_credits_x100, m.target_course_id::text,
               m.valid_from::text AS valid_from, m.valid_to::text AS valid_to
          FROM admissions.matching_equivalence_mappings(${request.sourceInstitution},
                 ${request.sourceCourseCode}, ${request.sourceCreditType},
                 ${request.sourceCreditsX100}::integer,
                 ${request.target.courseVersionId}::uuid) m`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    sourceInstitution: row.source_institution,
    sourceCourseCode: row.source_course_code,
    sourceCreditType: row.source_credit_type,
    frameworkVersionNo: Number(row.framework_version_no),
    minSourceCreditsX100: Number(row.min_source_credits_x100),
    targetCourseId: row.target_course_id,
    validFrom: isoDate(row.valid_from),
    validTo: row.valid_to === null ? null : isoDate(row.valid_to),
  }));
}

/**
 * The application's other transfer requests, so the approver sees every
 * credit already asked for, including a near-duplicate spelling no key
 * catches; the definer refuses an approval beyond the same source course's
 * credits.
 */
async function siblingsOf(
  tx: ContextTransaction,
  request: CreditTransferRequest,
): Promise<CreditTransferSibling[]> {
  if (request.kind !== 'transfer_credit') return [];
  const result = await tx.execute<{
    id: string;
    target_course_version_id: string;
    status: CreditTransferStatus;
    mapping_id: string | null;
    source_institution: string;
    source_course_code: string;
    source_credits_x100: number;
    source_credit_type: string;
    same_source: boolean;
  }>(
    sql`SELECT r.id::text, r.target_course_version_id::text,
               COALESCE((SELECT d.outcome FROM admissions.credit_transfer_decisions d
                          WHERE d.request_id = r.id ORDER BY d.sequence_no DESC LIMIT 1),
                        'submitted') AS status,
               (SELECT d.mapping_id::text FROM admissions.credit_transfer_decisions d
                 WHERE d.request_id = r.id AND d.sequence_no = 1) AS mapping_id,
               r.source_institution, r.source_course_code, r.source_credits_x100,
               r.source_credit_type,
               admissions.source_course_key(r.source_institution, r.source_course_code)
                 = admissions.source_course_key(${request.sourceInstitution},
                                                ${request.sourceCourseCode}) AS same_source
          FROM admissions.credit_transfer_requests r
         WHERE r.application_id = ${request.applicationId}::uuid
           AND r.id <> ${request.id}::uuid AND r.kind = 'transfer_credit'
         ORDER BY r.created_at, r.id
         LIMIT 20`,
  );
  return result.rows.map((row) => ({
    requestId: row.id,
    targetCourseVersionId: row.target_course_version_id,
    status: row.status,
    mappingId: row.mapping_id,
    sourceInstitution: row.source_institution,
    sourceCourseCode: row.source_course_code,
    sourceCreditsX100: Number(row.source_credits_x100),
    sourceCreditType: row.source_credit_type,
    sameSourceCourse: row.same_source,
  }));
}

async function caseIn(
  tx: ContextTransaction,
  caller: EquivalenceCaller,
  requestId: string,
): Promise<CreditTransferCase> {
  const [request] = await requestsIn(tx, { requestId });
  if (request === undefined) throw new NotFoundException();
  const application = await applicationFacts(tx, request.applicationId, null);
  // Nobody reviews their own application (conflict of interest).
  if (application.person_id === caller.personId) throw new NotFoundException();
  return {
    request,
    applicationNumber: application.application_number,
    handlingTenantId: application.handling_tenant_id,
    applicationStatus: application.status,
    matchingMappings: await mappingsFor(tx, request),
    siblingRequests: await siblingsOf(tx, request),
    allowedActions: allowedCreditTransferActions({
      viewerId: caller.personId,
      applicantId: application.person_id,
      requestedBy: request.requestedBy,
      kind: request.kind,
      applicationStatus: application.status,
      decisions: request.decisions,
    }),
  };
}

/** One request with the mappings that fit it, as the HQ equivalence approver reads it. */
export async function readCreditTransferCase(
  db: Database,
  caller: EquivalenceCaller,
  requestId: string,
): Promise<CreditTransferCase> {
  return withTransactionContext(db, hqContext(caller), (tx) => caseIn(tx, caller, requestId));
}

/**
 * The undecided requests (no decision, or a first approval only) of live
 * applications, oldest first in keyset pages by the request's id; never the
 * caller's own application.
 */
export async function listCreditTransferQueue(
  db: Database,
  caller: EquivalenceCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<CreditTransferPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<{
      request_id: string;
      application_id: string;
      application_number: string;
      handling_tenant_id: string;
      kind: CreditTransferKind;
      requested_by: string;
      requested_at: string | Date;
      first_approved_by: string | null;
    }>(
      sql`SELECT r.id::text AS request_id, a.id::text AS application_id, a.application_number,
                 a.handling_tenant_id::text, r.kind, r.requested_by::text,
                 r.created_at AS requested_at, f.decided_by::text AS first_approved_by
            FROM admissions.credit_transfer_requests r
            JOIN admissions.applications a ON a.id = r.application_id
            LEFT JOIN admissions.credit_transfer_decisions f
              ON f.request_id = r.id AND f.outcome = 'first_approval'
           WHERE a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made', 'accepted')
             AND a.person_id <> ${caller.personId}::uuid
             AND NOT EXISTS (SELECT 1 FROM admissions.credit_transfer_decisions d
                              WHERE d.request_id = r.id
                                AND d.outcome IN ('approved', 'refused'))
             ${query.afterId === undefined ? sql`` : sql`AND r.id > ${query.afterId}::uuid`}
           ORDER BY r.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        requestId: row.request_id,
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        kind: row.kind,
        status: row.first_approved_by === null ? 'submitted' : 'first_approval',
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

/** One approved transfer or prior-learning credit of an application. */
export interface ApprovedTransferCredit {
  readonly requestId: string;
  readonly kind: 'transfer_credit' | 'prior_learning';
  readonly targetCourseVersionId: string;
  readonly sourceInstitution: string;
  readonly sourceCourseCode: string | null;
  readonly sourceCourseTitle: string | null;
  readonly creditsX100: number;
  readonly creditType: string;
  /** The approver who completed the approval, and when. */
  readonly approvedBy: string;
  readonly approvedAt: string;
}

/**
 * The approved transfer credit of an application, as the caller's RLS shows
 * it (HEF-02: only after the completing approval). The student record and
 * course enrollment (task 29) read it in their own transaction and store it
 * as sis.external_credits.
 */
export async function readApprovedTransferCredits(
  tx: ContextTransaction,
  applicationId: string,
): Promise<ApprovedTransferCredit[]> {
  // Since task 29 the student record copies these rows into
  // sis.external_credits itself (admissions.approved_transfer_credits(),
  // read by sis.record_external_credits() at enrollment and after each
  // completed approval, see decideCreditTransfer()); this read stays for
  // admissions' own views.
  const result = await tx.execute<{
    request_id: string;
    kind: 'transfer_credit' | 'prior_learning';
    target_course_version_id: string;
    source_institution: string;
    source_course_code: string | null;
    source_course_title: string | null;
    awarded_credits_x100: number;
    awarded_credit_type: string;
    decided_by: string;
    created_at: string | Date;
  }>(
    sql`SELECT r.id::text AS request_id, r.kind, r.target_course_version_id::text,
               r.source_institution, r.source_course_code, r.source_course_title,
               d.awarded_credits_x100, d.awarded_credit_type, d.decided_by::text, d.created_at
          FROM admissions.credit_transfer_requests r
          JOIN admissions.credit_transfer_decisions d
            ON d.request_id = r.id AND d.outcome = 'approved'
         WHERE r.application_id = ${applicationId}::uuid
           AND r.kind IN ('transfer_credit', 'prior_learning')
         ORDER BY r.created_at, r.id`,
  );
  return result.rows.map((row) => ({
    requestId: row.request_id,
    kind: row.kind,
    targetCourseVersionId: row.target_course_version_id,
    sourceInstitution: row.source_institution,
    sourceCourseCode: row.source_course_code,
    sourceCourseTitle: row.source_course_title,
    creditsX100: Number(row.awarded_credits_x100),
    creditType: row.awarded_credit_type,
    approvedBy: row.decided_by,
    approvedAt: iso(row.created_at),
  }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// The approver's evidence download (CMS-ADM-02; Decisions 51)
// ---------------------------------------------------------------------------

/**
 * A presigned GET of a request's evidence document for an HQ equivalence
 * approver while the request is undecided; the database answers the object
 * only when the file is the applicant's own clean evidence upload, and the
 * read is audited on HQ's stream before the link exists (SEC-07).
 */
export async function issueCreditTransferDocumentDownload(
  db: Database,
  storage: ObjectStorage,
  input: { readonly caller: EquivalenceCaller; readonly requestId: string; readonly route: string },
): Promise<FileDownload> {
  const { caller, requestId } = input;
  const file = await mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<{
        file_id: string;
        object_key: string;
        version_id: string;
        content_type: string;
      }>(
        sql`SELECT f.file_id::text, f.object_key, f.version_id, f.content_type
              FROM admissions.credit_transfer_document_file(${requestId}::uuid) f`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      await auditEquivalence(tx, {
        tenantId: HQ_TENANT_ID,
        personId: caller.personId,
        action: 'admissions.credit_transfer_document.download_issued',
        requestId,
        route: input.route,
        reasonCode: 'academic_evidence',
        category: 'data_access',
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
