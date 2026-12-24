import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type AuditEventInput,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { agreementRefusal, teachOutRefusal } from '../../../franchise/index.js';
import {
  centreCountryCode,
  governingFranchiseId,
  tenantCountryCode,
  tenantLifecycleDecision,
} from '../../../tenancy/index.js';
import {
  EnrollmentRefusedError,
  isEnrollmentRefusalCode,
  isWellFormedRequest,
  type EnrollmentGateDecision,
  type EnrollmentGateRequest,
  type EnrollmentRefusalCode,
} from '../domain/enrollment-gate.js';

// The enrollment gate (Milestone 1 task 16; REG-01, REG-02, HEF-01, HEF-03,
// OPS-03; milestone Decisions 16 and 20): the one answer to "may this
// program version be sold or enrolled here". Every path that creates a
// lead, application, offer, student, program enrollment or course
// enrollment calls it (milestone rule "Enrollment only through the gate").
//
// It fails closed, in this order, each read in its own transaction because
// each belongs to another module (D9):
// 1. the request is well formed (domain/enrollment-gate.ts);
// 2. the tenant may recruit or enrol now, its country, and for delivery at
//    a centre that the centre is an active centre of the tenant in the
//    delivery country (task 15, core definers);
// 3. the program version exists and is not retired, with its level and
//    awarding body (curriculum, kind R; no curriculum module exists yet,
//    so the gate reads its reference tables directly);
// 4. a named territory lies in the delivery country (franchise, kind R);
// 5. the agreement of the franchise that governs the tenant (itself, or
//    the nearest franchise above a centre; none for HQ, regions and
//    countries) is signed and current, lists the program, allows the
//    delivery mode (an online-only franchise sells online delivery only)
//    and, for a named territory, holds a current right on it or an
//    ancestor (task 20; FMS-02, FMS-03, FMS-06; core.
//    governing_franchise_id() and franchise.agreement_refusal()); and, for
//    a new enrolment, its teach-out is funded: the latest decided funding
//    check of its current plan is sufficient (task 21; HEF-12, Decisions 37
//    and 44; franchise.teach_out_refusal()). A shortfall stops new
//    enrolment, never existing students' access (FMS-08, REG-06);
// 6. the tenant's country (none for HQ and regions) and the delivery
//    country are approved, with a
//    complete legal review and five distinct signatories, and a current
//    authorization covers the program version, delivery country, mode,
//    level, awarding body and location, with its own five signatories
//    (compliance.enrollment_refusal(), migration 20261222100000).
// Every refusal writes `compliance.enrollment.denied` with its reason code
// (HEF-01 "deny and log"). There is no override argument and no
// override path: no role, franchise or HQ, can pass a refusal (OPS-03);
// the only way through is a reviewed change to the reference data.
//
// The delivery country and place come from the caller, who derives them
// from server-side records (the applicant's or student's country for
// online delivery, the centre's for delivery at a centre), never from a
// form field; the gate checks that a named centre or territory lies in
// that country.
//
// The gate decides from facts at the time of the call; the caller makes
// its write in its own transaction afterwards. Reference data changes only
// through reviewed files, and the tenant status through the lifecycle
// functions, so the window between the answer and the write is short and
// every such change is itself audited.

/** Who asks, from the server side only: the guard's principal and its scope. */
export interface EnrollmentGateCaller {
  /** The caller's own transaction context (TEN-01), on the pool of `db`. */
  readonly context: TransactionContext;
  /** The audit actor: the signed-in person, a service or the worker. */
  readonly actor: AuditEventInput['actor'];
}

/** Options for tests and jobs. */
export interface EnrollmentGateOptions {
  /** The audit clock; defaults to the system clock. */
  readonly now?: () => Date;
}

interface ProgramFacts {
  readonly programId: string;
  readonly status: string;
  readonly level: string;
  readonly awardingBody: string;
}

type Step<T> = { readonly refused: EnrollmentRefusalCode } | { readonly value: T };

/**
 * Checks the gate and returns its decision; a refusal is audited before it
 * is returned. `db` is the caller's writer (app_api, app_api_hq or
 * app_worker).
 */
export async function checkEnrollmentGate(
  db: Database,
  caller: EnrollmentGateCaller,
  request: EnrollmentGateRequest,
  options: EnrollmentGateOptions = {},
): Promise<EnrollmentGateDecision> {
  const decision = await decide(db, caller.context, request);
  if (!decision.allowed) {
    await auditRefusal(db, caller, request, decision.reasonCode, options.now ?? (() => new Date()));
  }
  return decision;
}

/**
 * Like checkEnrollmentGate(), but throws EnrollmentRefusedError on a
 * refusal and returns the authorization that allows the sale or
 * enrollment, for the caller to keep with its record.
 */
export async function assertEnrollmentAllowed(
  db: Database,
  caller: EnrollmentGateCaller,
  request: EnrollmentGateRequest,
  options: EnrollmentGateOptions = {},
): Promise<{ readonly programAuthorizationId: string }> {
  const decision = await checkEnrollmentGate(db, caller, request, options);
  if (!decision.allowed) throw new EnrollmentRefusedError(decision.reasonCode, request.activity);
  return { programAuthorizationId: decision.programAuthorizationId };
}

/** The program enrollment a further course belongs to, decided from sis's own facts. */
export interface ContinuingStudyRequest {
  readonly studentId: string;
  readonly programEnrollmentId: string;
}

/**
 * The gate for an existing student's further course (Milestone 1 task 29;
 * FMS-08, REG-06, FINF-07, Decisions 44; milestone rule "Enrollment only
 * through the gate"). A course within a current program enrollment is
 * continuing study, not a new sale or enrollment: the program enrollment
 * passed the full gate when it was made and keeps its authorization for
 * life (CMS-SIS-02), so a suspended or closing franchise, an unfunded
 * teach-out, a retired program version or a lapsed authorization never
 * stops it. The gate decides that itself, in its own transaction, from the
 * program enrollment sis holds (sis.continuing_study_facts(), for the
 * student or the HQ registrar only), never from caller input (task 21
 * security review): the enrollment must exist, be the student's and be
 * active. A refusal is audited (HEF-01 "deny and log") and thrown as
 * EnrollmentRefusedError. Returns the program enrollment's authorization.
 */
export async function assertContinuingStudy(
  db: Database,
  caller: EnrollmentGateCaller,
  request: ContinuingStudyRequest,
  options: EnrollmentGateOptions = {},
): Promise<{ readonly programAuthorizationId: string }> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const facts =
    uuid.test(request.studentId) && uuid.test(request.programEnrollmentId)
      ? await withTransactionContext(db, caller.context, async (tx) => {
          const result = await tx.execute<{
            student_id: string;
            tenant_id: string;
            program_version_id: string;
            status: string;
            program_authorization_id: string;
          }>(
            sql`SELECT f.student_id::text, f.tenant_id::text, f.program_version_id::text,
                       f.status, f.program_authorization_id::text
                  FROM sis.continuing_study_facts(${request.programEnrollmentId}::uuid) f`,
          );
          return result.rows[0];
        })
      : undefined;
  if (facts?.student_id === request.studentId && facts.status === 'active') {
    return { programAuthorizationId: facts.program_authorization_id };
  }
  const now = options.now ?? (() => new Date());
  const correlationId = getCorrelationId();
  // HQ's stream: the record is HQ's, and the caller may not be in the
  // franchise's scope (codes and ids only, D12).
  await withTransactionContext(db, caller.context, (tx) =>
    writeAuditEvent(tx, {
      tenantId: HQ_TENANT_ID,
      occurredAt: now(),
      category: 'authorization',
      action: 'compliance.enrollment.denied',
      outcome: 'denied',
      reasonCode: 'compliance.not_continuing_student',
      severity: 'low',
      actor: caller.actor,
      ...(correlationId === undefined ? {} : { correlationId }),
      details: {
        kind: 'plain',
        schemaVersion: 1,
        values: {
          activity: 'enrol',
          delivery_mode: null,
          location_type: null,
          program_version_id: facts?.program_version_id ?? null,
        },
      },
    }),
  );
  throw new EnrollmentRefusedError('compliance.not_continuing_student', 'enrol');
}

/**
 * The gate's decision without the refusal audit event, for read-only
 * callers that only show whether a sale is allowed: the public catalog
 * (Milestone 1 task 22) asks for every entry it lists, and a page view is
 * not a sale or an enrollment attempt (HEF-01 "deny and log" applies to
 * those, which call checkEnrollmentGate()). Never use it before a write.
 */
export function previewEnrollmentGate(
  db: Database,
  context: TransactionContext,
  request: EnrollmentGateRequest,
): Promise<EnrollmentGateDecision> {
  return decide(db, context, request);
}

/** The recognition text of a program authorization, word for word (HEF-03). */
export interface AuthorizationRecognition {
  readonly awardingBody: string;
  readonly recognitionNotes: string;
  /**
   * The curriculum program the authorization covers, so a payment can check
   * that the disclosure a student confirmed belongs to the invoice's program
   * (Milestone 1 task 31).
   */
  readonly programId: string;
}

/**
 * The awarding body and recognition notes of an authorization, exactly as
 * signed (HEF-03, milestone Decisions 16), and its program, or undefined for
 * an unknown id. Kind R reference data, each schema read in a transaction
 * of its own (D9).
 */
export async function readAuthorizationRecognition(
  db: Database,
  context: TransactionContext,
  programAuthorizationId: string,
): Promise<AuthorizationRecognition | undefined> {
  const authorization = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      awarding_body: string;
      recognition_notes: string;
      program_version_id: string;
    }>(
      sql`SELECT a.awarding_body, a.recognition_notes, a.program_version_id::text AS program_version_id
            FROM compliance.program_authorizations a
           WHERE a.id = ${programAuthorizationId}::uuid`,
    );
    return result.rows[0];
  });
  if (authorization === undefined) return undefined;
  const programId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ program_id: string }>(
      sql`SELECT v.program_id::text AS program_id FROM curriculum.program_versions v
           WHERE v.id = ${authorization.program_version_id}::uuid`,
    );
    return result.rows[0]?.program_id;
  });
  if (programId === undefined) return undefined;
  return {
    awardingBody: authorization.awarding_body,
    recognitionNotes: authorization.recognition_notes,
    programId,
  };
}

async function decide(
  db: Database,
  context: TransactionContext,
  request: EnrollmentGateRequest,
): Promise<EnrollmentGateDecision> {
  const refuse = (reasonCode: EnrollmentRefusalCode): EnrollmentGateDecision => ({
    allowed: false,
    reasonCode,
  });
  if (!isWellFormedRequest(request)) return refuse('compliance.request_invalid');

  const tenant = await withTransactionContext(
    db,
    context,
    async (tx): Promise<Step<string | null>> => {
      const lifecycle = await tenantLifecycleDecision(tx, request.tenantId, request.activity);
      if (!lifecycle.allowed) return { refused: lifecycle.reasonCode! };
      if (request.location.type === 'centre') {
        const centreCountry = await centreCountryCode(tx, request.tenantId, request.location.ref);
        if (centreCountry !== request.deliveryCountryCode) {
          return { refused: 'compliance.location_country_mismatch' };
        }
      }
      // NULL for HQ and regions: only the delivery country is then checked.
      return { value: await tenantCountryCode(tx, request.tenantId) };
    },
  );
  if ('refused' in tenant) return refuse(tenant.refused);

  const program = await withTransactionContext(
    db,
    context,
    async (tx): Promise<Step<ProgramFacts>> => {
      const result = await tx.execute<{
        program_id: string;
        status: string;
        level: string;
        awarding_body: string;
      }>(
        sql`SELECT p.id::text AS program_id, v.status, p.level, p.awarding_body
              FROM curriculum.program_versions v
              JOIN curriculum.programs p ON p.id = v.program_id
             WHERE v.id = ${request.programVersionId}::uuid`,
      );
      const row = result.rows[0];
      if (row === undefined) return { refused: 'compliance.program_version_not_found' };
      return {
        value: {
          programId: row.program_id,
          status: row.status,
          level: row.level,
          awardingBody: row.awarding_body,
        },
      };
    },
  );
  if ('refused' in program) return refuse(program.refused);
  // A retired version takes no new students; its cohorts keep it (CMS-SIS-02).
  if (program.value.status !== 'approved') return refuse('compliance.program_version_retired');

  if (request.location.type === 'territory') {
    const inCountry = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM franchise.territories t
                            WHERE t.country_code = ${request.deliveryCountryCode}
                              AND t.area_code = ${request.location.ref}) AS found`,
      );
      return result.rows[0]?.found === true;
    });
    if (!inCountry) return refuse('compliance.location_country_mismatch');
  }

  // The commercial half (task 20): what the franchise's agreement allows.
  const franchiseId = await withTransactionContext(db, context, (tx) =>
    governingFranchiseId(tx, request.tenantId),
  );
  if (franchiseId !== null) {
    const refusal = await withTransactionContext(db, context, (tx) =>
      agreementRefusal(tx, {
        franchiseId,
        programId: program.value.programId,
        deliveryCountryCode: request.deliveryCountryCode,
        deliveryMode: request.deliveryMode,
        location: request.location,
      }),
    );
    if (refusal !== null) return refuse(refusal);
    // Every `enrol` here is a new program enrollment. An existing student's
    // further course goes through assertContinuingStudy() instead (task 29)
    // and never reaches this check (Decisions 44: a shortfall never touches
    // existing students' learning).
    if (request.activity === 'enrol') {
      const unfunded = await withTransactionContext(db, context, (tx) =>
        teachOutRefusal(tx, franchiseId),
      );
      if (unfunded !== null) return refuse(unfunded);
    }
  }

  const answer = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ refusal: string | null; authorization_id: string | null }>(
      sql`SELECT r.refusal, r.program_authorization_id::text AS authorization_id
            FROM compliance.enrollment_refusal(
                   ${request.programVersionId}::uuid, ${program.value.level},
                   ${program.value.awardingBody}, ${tenant.value}, ${request.deliveryCountryCode},
                   ${request.deliveryMode}, ${request.location.type}, ${request.location.ref}) r`,
    );
    return result.rows[0];
  });
  if (answer === undefined) return refuse('compliance.request_invalid');
  if (answer.refusal !== null) {
    // An unknown code is still a refusal; it is logged as a malformed answer.
    return refuse(
      isEnrollmentRefusalCode(answer.refusal) ? answer.refusal : 'compliance.request_invalid',
    );
  }
  if (answer.authorization_id === null) return refuse('compliance.program_not_authorized');
  return { allowed: true, programAuthorizationId: answer.authorization_id };
}

/**
 * Writes `compliance.enrollment.denied` (HEF-01 "deny and log"): codes and
 * ids only, never the delivery country or other personal data (D12). The
 * event goes to the tenant's stream when the caller acts in its scope,
 * otherwise to the HQ stream as the caller's own event (an applicant is
 * never in the franchise's scope; data model 2.19.5).
 */
async function auditRefusal(
  db: Database,
  caller: EnrollmentGateCaller,
  request: EnrollmentGateRequest,
  reasonCode: EnrollmentRefusalCode,
  now: () => Date,
): Promise<void> {
  const inScope =
    reasonCode !== 'compliance.request_invalid' &&
    reasonCode !== 'core.tenant_not_found' &&
    (caller.context.scopeAll || caller.context.tenantIds.includes(request.tenantId));
  const validId = (value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null;
  const oneOf = <T extends string>(value: string, allowed: readonly T[]): T | null =>
    (allowed as readonly string[]).includes(value) ? (value as T) : null;
  const correlationId = getCorrelationId();
  await withTransactionContext(db, caller.context, (tx) =>
    writeAuditEvent(tx, {
      tenantId: inScope ? request.tenantId : HQ_TENANT_ID,
      occurredAt: now(),
      category: 'authorization',
      action: 'compliance.enrollment.denied',
      outcome: 'denied',
      reasonCode,
      severity: 'low',
      actor: caller.actor,
      ...(validId(request.tenantId) === null
        ? {}
        : { target: { type: 'core.tenant', id: request.tenantId, tenantId: request.tenantId } }),
      ...(correlationId === undefined ? {} : { correlationId }),
      details: {
        kind: 'plain',
        schemaVersion: 1,
        values: {
          activity: oneOf(request.activity, ['recruit', 'enrol']),
          delivery_mode: oneOf(request.deliveryMode, ['online', 'support_centre', 'hybrid']),
          location_type: oneOf(request.location.type, ['online', 'country', 'territory', 'centre']),
          program_version_id: validId(request.programVersionId),
        },
      },
    }),
  );
}
