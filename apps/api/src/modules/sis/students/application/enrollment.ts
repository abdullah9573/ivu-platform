import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  checkEnrollmentGate,
  DELIVERY_MODES,
  type DeliveryMode,
  type EnrollmentGateCaller,
} from '../../../compliance/index.js';
import {
  enrollmentGateRequest,
  isWaitingCode,
  type EnrollmentGateFacts,
  type EnrollmentOutcome,
} from '../domain/student-rules.js';
import { recordExternalCredits } from '../../course-registration/application/course-registration.js';
import { raiseEnrollmentAlert } from './enrollment-alerts.js';
import { raiseEnrollmentWindowAlert } from './enrollment-window-alerts.js';

// Creating the student record and the program enrollment from an accepted
// application (Milestone 1 task 28; SRS CMS-ADM-05, HEF-01, CMS-SIS-02;
// milestone rule "Enrollment only through the gate"; migrations
// 20261225000100 to 20261225000400, decision log 2026-12-25).
//
// One idempotent step, safe to call any number of times, from three places:
// the applicant's acceptance, the counsellor's last condition found met, and
// the worker's repair sweep (each after its own step has committed, D9):
// 1. a probe (sis.enroll_accepted_application() without an authorization)
//    answers an existing enrollment again, or why the application is not
//    ready, and writes nothing;
// 2. the enrollment gate (task 16, activity `enrol`) runs for a ready
//    application; a refusal is audited by the gate (HEF-01 "deny and log")
//    and nothing is created;
// 3. the definer creates the student record (once per person), the program
//    enrollment, its history and the delivering link with the gate's
//    authorization, and their audit events, in one transaction;
// 4. the student's person links are brought in line (core.link_student()) in
//    a core-only transaction; the worker's repair catches a failure there.

const logger = new Logger('Sis');

/**
 * What failed, as codes only: the SQLSTATE and the `<module>.<code>:` prefix
 * of a database refusal (our definers' messages carry no personal data).
 */
function failureOf(error: unknown): { readonly sqlState?: string; readonly refusal?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const refusal = /^([a-z]+\.[a-z_]+):/.exec(current.message)?.[1];
      return { sqlState: code, ...(refusal === undefined ? {} : { refusal }) };
    }
    current = current.cause;
  }
  return {};
}

/** The worker's transaction: HQ owns the record; no person. */
const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

interface DefinerRow extends Record<string, unknown> {
  enrollment_outcome: string;
  enrolled_student_id: string | null;
  enrollment_id: string | null;
  enrollment_created: boolean;
  student_created: boolean;
}

/** A definer answer as an outcome; `gate_required` means the gate must run first. */
function outcomeOf(row: DefinerRow | undefined): EnrollmentOutcome | 'gate_required' {
  if (row === undefined) return { kind: 'refused', code: 'sis.application_not_found' };
  if (row.enrollment_outcome === 'enrolled') {
    return {
      kind: 'enrolled',
      studentId: row.enrolled_student_id!,
      programEnrollmentId: row.enrollment_id!,
      created: row.enrollment_created,
      studentCreated: row.student_created,
    };
  }
  if (row.enrollment_outcome === 'gate_required') return 'gate_required';
  if (isWaitingCode(row.enrollment_outcome)) {
    return { kind: 'waiting', code: row.enrollment_outcome };
  }
  return { kind: 'refused', code: row.enrollment_outcome };
}

async function callDefiner(
  db: Database,
  context: TransactionContext,
  applicationId: string,
  authorizationId: string | null,
): Promise<EnrollmentOutcome | 'gate_required'> {
  // The definer writes its own audit events (02 D4 protected write paths).
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<DefinerRow>(
      sql`SELECT r.enrollment_outcome, r.enrolled_student_id::text, r.enrollment_id::text,
                 r.enrollment_created, r.student_created
            FROM sis.enroll_accepted_application(${applicationId}::uuid,
                                                 ${authorizationId}::uuid,
                                                 ${getCorrelationId() ?? null}::uuid) r`,
    );
    return outcomeOf(result.rows[0]);
  });
}

/**
 * The student's person links in line with their student links, so staff of
 * the tenant they study with read their personal data (core.link_student();
 * D14). Its own core-only transaction (D9); a failure is logged with a code
 * only and repaired by the worker.
 */
export async function linkStudentPersons(
  db: Database,
  context: TransactionContext,
  studentId: string,
): Promise<boolean> {
  try {
    await withTransactionContext(db, context, (tx) =>
      tx.execute(sql`SELECT core.link_student(${studentId}::uuid)`),
    );
    return true;
  } catch (error) {
    logger.warn(
      { code: 'sis.student_person_links_failed', ...failureOf(error) },
      'Student person links deferred',
    );
    return false;
  }
}

/**
 * Turns an accepted application into the student record and its program
 * enrollment, once (CMS-ADM-05). `facts` are the application's gate facts
 * from the server side (admissions.application_gate_facts() or the sweep);
 * the definer checks them against the record again.
 */
export async function enrollAcceptedApplication(
  db: Database,
  caller: EnrollmentGateCaller,
  applicationId: string,
  facts: EnrollmentGateFacts,
): Promise<EnrollmentOutcome> {
  const probe = await callDefiner(db, caller.context, applicationId, null);
  let outcome: EnrollmentOutcome;
  if (probe !== 'gate_required') {
    outcome = probe;
  } else {
    const decision = await checkEnrollmentGate(db, caller, enrollmentGateRequest(facts));
    if (!decision.allowed) {
      // Staff hear that it is held, never why (owner decision 2026-12-24).
      await raiseHeldAlerts(db, caller.context, applicationId);
      return { kind: 'refused', code: decision.reasonCode };
    }
    const written = await callDefiner(
      db,
      caller.context,
      applicationId,
      decision.programAuthorizationId,
    );
    // A concurrent step changed the record between the probe and the write.
    outcome = written === 'gate_required' ? { kind: 'refused', code: 'sis.retry' } : written;
  }
  if (outcome.kind === 'enrolled') {
    await linkStudentPersons(db, caller.context, outcome.studentId);
    // Approved transfer credit joins the record (task 29, HEF-02).
    await recordExternalCredits(db, caller.context, applicationId);
  } else if (outcome.kind === 'waiting' && HELD_CODES.has(outcome.code)) {
    await raiseHeldAlerts(db, caller.context, applicationId);
  }
  return outcome;
}

/**
 * The alerts of a held application: staff hear once that it is held, and
 * HQ admissions once more when its intake closes within the alert days
 * (task 28c; the worker's sweep only, the definer checks).
 */
async function raiseHeldAlerts(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<void> {
  await raiseEnrollmentAlert(db, context, applicationId);
  await raiseEnrollmentWindowAlert(db, context, applicationId);
}

/**
 * Waiting codes that hold an accepted application with every condition met
 * (a check, a duplicate-person review): staff are told, once each. A normal
 * wait (not accepted, a condition pending) tells nobody.
 */
const HELD_CODES: ReadonlySet<string> = new Set(['checks_not_passed', 'duplicate_person_review']);

/**
 * The same step, for a caller that must never fail because of it (the
 * acceptance and the condition decision answer their own result): any
 * error is logged with a code only, and the worker's sweep tries again.
 */
export async function tryEnrollAcceptedApplication(
  db: Database,
  caller: EnrollmentGateCaller,
  applicationId: string,
  facts: EnrollmentGateFacts,
): Promise<EnrollmentOutcome | undefined> {
  try {
    return await enrollAcceptedApplication(db, caller, applicationId, facts);
  } catch (error) {
    logger.warn(
      { code: 'sis.enrollment_deferred', ...failureOf(error) },
      'Enrollment deferred to the worker sweep',
    );
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The worker's repairs
// ---------------------------------------------------------------------------

/** Accepted applications per page of the enrollment sweep. */
export const ENROLLMENT_SWEEP_BATCH = 100;

/** At most this many pages per run, so one run stays short. */
const MAX_SWEEP_PAGES = 50;

/**
 * How far back the sweep looks: applications accepted in the last 400 days
 * (an intake's session is at most a year away from its acceptance; the
 * definer also skips intakes that have ended). An older acceptance without
 * a student needs a person, not a retry.
 */
export const ENROLLMENT_SWEEP_WINDOW_MS = 400 * 24 * 60 * 60 * 1000;

/** What one sweep run did, and where the next run starts. */
export interface EnrollmentSweepResult {
  readonly enrolled: number;
  readonly waiting: number;
  readonly refused: number;
  readonly failed: number;
  /** The last application read, or null when this run reached the end (the next starts over). */
  readonly nextCursor: string | null;
}

/** Where a sweep run starts and how much it reads. */
export interface EnrollmentSweepOptions {
  /** The previous run's nextCursor; null starts from the first application. */
  readonly after?: string | null;
  readonly batchSize?: number;
  readonly maxPages?: number;
  /** The clock, so tests never depend on the real date. */
  readonly now?: () => Date;
}

interface PendingRow extends Record<string, unknown> {
  application_id: string;
  handling_tenant_id: string;
  program_version_id: string;
  country_code: string;
  delivery_mode: string;
  pending: boolean;
}

function deliveryModeOf(value: string): DeliveryMode | undefined {
  return (DELIVERY_MODES as readonly string[]).includes(value)
    ? (value as DeliveryMode)
    : undefined;
}

/**
 * Enrolls every recently accepted application still without an enrollment
 * whose intake has not ended (sis.pending_enrollments()), page by page in
 * application order, each through enrollAcceptedApplication() as the
 * system. A step one path missed (a failure after the acceptance, a
 * condition met by someone else, a duplicate-person review resolved later)
 * is done here. A run reads at most `maxPages` pages and returns where it
 * stopped, so the next run continues there and every application is
 * reached in turn however many there are (security review of task 28).
 */
export async function runEnrollmentSweep(
  db: Database,
  options: EnrollmentSweepOptions = {},
): Promise<EnrollmentSweepResult> {
  const batchSize = options.batchSize ?? ENROLLMENT_SWEEP_BATCH;
  const maxPages = options.maxPages ?? MAX_SWEEP_PAGES;
  const since = new Date(
    (options.now ?? (() => new Date()))().getTime() - ENROLLMENT_SWEEP_WINDOW_MS,
  );
  const counts = { enrolled: 0, waiting: 0, refused: 0, failed: 0 };
  const caller: EnrollmentGateCaller = {
    context: WORKER_CONTEXT,
    actor: { type: 'system', id: null },
  };
  let after: string | null = options.after ?? null;
  for (let page = 0; page < maxPages; page += 1) {
    const cursor: string | null = after;
    const rows: PendingRow[] = await withTransactionContext(
      db,
      WORKER_CONTEXT,
      async (tx) =>
        (
          await tx.execute<PendingRow>(
            sql`SELECT p.application_id::text, p.handling_tenant_id::text,
                     p.program_version_id::text, p.country_code, p.delivery_mode, p.pending
                FROM sis.pending_enrollments(${cursor}::uuid, ${batchSize}::integer,
                                             ${since.toISOString()}::timestamptz) p`,
          )
        ).rows,
    );
    for (const row of rows) {
      const deliveryMode = deliveryModeOf(row.delivery_mode);
      if (!row.pending || deliveryMode === undefined) continue;
      try {
        const outcome = await enrollAcceptedApplication(db, caller, row.application_id, {
          tenantId: row.handling_tenant_id,
          programVersionId: row.program_version_id,
          countryCode: row.country_code,
          deliveryMode,
        });
        if (outcome.kind === 'enrolled') counts.enrolled += 1;
        else if (outcome.kind === 'waiting') counts.waiting += 1;
        else counts.refused += 1;
      } catch {
        counts.failed += 1;
      }
    }
    if (rows.length < batchSize) {
      after = null;
      break;
    }
    after = rows[rows.length - 1]!.application_id;
  }
  if (counts.failed > 0) {
    logger.warn({ code: 'sis.enrollment_sweep_failures', count: counts.failed }, 'Sweep failures');
  }
  return { ...counts, nextCursor: after };
}

/** Students repaired per call of the person-link repair. */
export const STUDENT_LINK_BATCH = 200;

/** At most this many batches per run. */
const MAX_LINK_BATCHES = 20;

/**
 * Repairs the student person links that differ from the student links
 * (core.reconcile_student_links()), in batches, each call its own
 * transaction; returns how many students it repaired.
 */
export async function reconcileStudentPersonLinks(
  pool: Pick<pg.Pool, 'query'>,
  batchSize = STUDENT_LINK_BATCH,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_LINK_BATCHES; batch += 1) {
    const { rows } = await pool.query<{ repaired: number }>(
      'SELECT core.reconcile_student_links($1::int) AS repaired',
      [batchSize],
    );
    const repaired = Number(rows[0]?.repaired ?? 0);
    total += repaired;
    if (repaired < batchSize) break;
  }
  return total;
}
