import {
  StudentRegistrationSchema,
  type AddCourseEnrollmentRequest,
  type ApproveEnrollmentOverrideRequest,
  type CourseChangeReason,
  type DeferCourseEnrollmentRequest,
  type HoldReleaseReason,
  type JoinWaitlistRequest,
  type PlaceHoldRequest,
  type StudentRegistration,
} from '@ivu/contracts';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { assertContinuingStudy, EnrollmentRefusedError } from '../../../compliance/index.js';
import {
  STRUCTURE_READ_TIMEOUT_MS,
  structureContext,
  structureProblem,
  type StructureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { COURSE_ERROR_STATUS, courseErrorOf, duplicateCodeOf } from '../domain/course-rules.js';

const logger = new Logger('Sis');

// Course registration (Milestone 1 task 29; SRS CMS-SIS-03, OPS-06,
// FINF-07, FMS-08, REG-06; migrations 20261230400200 to 20261230400500;
// decision log 2026-12-24, task 29). The HQ registrar adds, repeats, drops,
// withdraws and defers courses, keeps waitlists, approves overrides and
// places holds; the student reads their own registration. Every write is a
// definer of fn_sis_courses that checks the registrar's code again and
// holds the deadlines, requisites, attempts and seats; this layer adds the
// continuing-study gate (milestone rule "Enrollment only through the gate"),
// the path's student check and one Idempotency-Key per step in sis's own
// key table on the HQ tenant (D9, D13). A refusal is a fixed code, never a
// database message (PG-8). No hold is read to refuse anything (FINF-07).

/** A write of the registrar: the guards' caller and the request's key. */
export type RegistrarWrite = StructureWriteRequest;

function sqlStateOf(error: unknown): { state?: string; constraint?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (current as { constraint?: unknown }).constraint;
      return { state: code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

/** Turns a course registration refusal into a fixed problem; others pass on. */
export function courseProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof EnrollmentRefusedError) return new ConflictException({ code: error.code });
  const code = courseErrorOf(error);
  if (code !== undefined) {
    const status = COURSE_ERROR_STATUS[code];
    if (status === 403) return new ForbiddenException({ code });
    if (status === 404) return new NotFoundException();
    if (status === 409) return new ConflictException({ code });
    if (status === 429) return new HttpException({ code }, 429);
    return new UnprocessableEntityException({ code });
  }
  const { state, constraint } = sqlStateOf(error);
  // A concurrent duplicate reaches the unique index the definer's check
  // guards (no second active enrollment, one live waitlist place).
  if (state === '23505') return new ConflictException({ code: duplicateCodeOf(constraint) });
  return structureProblem(error);
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw courseProblem(error);
  }
}

interface RegistrationDocument {
  readonly [key: string]: unknown;
}

/** Instants as the contracts write them (ISO 8601, milliseconds, UTC). */
function instant(value: unknown): unknown {
  return typeof value === 'string' ? new Date(value).toISOString() : value;
}

function normalised(document: RegistrationDocument): StudentRegistration {
  const list = (key: string, fields: readonly string[]): unknown[] =>
    ((document[key] as RegistrationDocument[] | undefined) ?? []).map((row) => {
      const copy: Record<string, unknown> = { ...row };
      for (const field of fields) copy[field] = instant(copy[field]);
      return copy;
    });
  return StudentRegistrationSchema.parse({
    studentId: document.studentId,
    studentNumber: document.studentNumber,
    courseEnrollments: list('courseEnrollments', ['enrolledAt', 'endedAt']),
    waitlistEntries: list('waitlistEntries', ['requestedAt', 'offerExpiresAt']),
    overrides: list('overrides', ['approvedAt']),
    externalCredits: list('externalCredits', ['approvedAt']),
    holds: list('holds', ['placedAt', 'releasedAt']),
  });
}

/** A student's registration in the open transaction (the definer checks who may read it). */
export async function registrationIn(
  tx: ContextTransaction,
  studentId: string,
): Promise<StudentRegistration | undefined> {
  const result = await tx.execute<{ registration: RegistrationDocument | null }>(
    sql`SELECT sis.student_registration(${studentId}::uuid) AS registration`,
  );
  const document = result.rows[0]?.registration ?? null;
  return document === null ? undefined : normalised(document);
}

/**
 * A student's registration for the HQ registrar (the definer checks the
 * code again), or undefined for an unknown student.
 */
export function readStudentRegistration(
  db: Database,
  request: Pick<RegistrarWrite, 'caller'>,
  studentId: string,
): Promise<StudentRegistration | undefined> {
  return mapped(() =>
    withTransactionContext(
      db,
      structureContext(request.caller),
      (tx) => registrationIn(tx, studentId),
      {
        statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS,
      },
    ),
  );
}

/**
 * The signed-in student's own registration, in self scope (D4): never
 * hidden by a hold, an arrears or a franchise's status (FINF-07, FMS-08).
 */
export function readOwnRegistration(
  db: Database,
  personId: string,
): Promise<StudentRegistration | undefined> {
  const context: TransactionContext = { tenantIds: [], personId, scopeAll: false };
  return mapped(() =>
    withTransactionContext(db, context, (tx) => registrationIn(tx, personId), {
      statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS,
    }),
  );
}

/** The result of a registrar write: the outcome and the registration after it. */
export interface RegistrationChange {
  readonly outcome: IdempotentOutcome<StudentRegistration>;
  readonly value: StudentRegistration;
}

/**
 * Runs one registrar step at most once per key (SRS §19, D13), then answers
 * the student's registration as it is now (a replay reads it again; no
 * response body is stored).
 */
async function registrarWrite(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  statusCode: 200 | 201,
  step: (tx: ContextTransaction, correlationId: string | null) => Promise<void>,
): Promise<RegistrationChange> {
  return mapped(async () => {
    const outcome = await executeIdempotent(
      db,
      structureContext(request.caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
      async (tx) => {
        await step(tx, getCorrelationId() ?? null);
        const value = await registrationIn(tx, studentId);
        if (value === undefined) throw new NotFoundException();
        return {
          result: { statusCode, resourceType: 'sis.student', resourceId: studentId },
          value,
        };
      },
      { keySchema: 'sis' },
    );
    const value = outcome.replayed
      ? await readStudentRegistration(db, request, studentId)
      : outcome.value;
    if (value === undefined) throw new NotFoundException();
    return { outcome, value };
  });
}

/** The student's registration, or 404 when the student is unknown. */
async function existingRegistration(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
): Promise<StudentRegistration> {
  const registration = await readStudentRegistration(db, request, studentId);
  if (registration === undefined) throw new NotFoundException();
  return registration;
}

/**
 * Adds (or repeats) a course: the continuing-study gate for a new key (its
 * own transactions, audited on refusal), then the definer in the keyed step.
 */
export async function addCourseEnrollment(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  body: AddCourseEnrollmentRequest,
): Promise<RegistrationChange> {
  // The gate runs before the keyed step and only for a new key: a replay
  // answers its stored result without it, and the keyed work stays inside
  // its own transaction (its own connection, D9; as eligibility does).
  if (!(await isReplay(db, request))) {
    await mapped(() => continuingStudy(db, request, studentId, body.programEnrollmentId));
  }
  return registrarWrite(db, request, studentId, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.add_course_enrollment(${body.programEnrollmentId}::uuid,
                                           ${body.courseOfferingId}::uuid,
                                           ${body.sectionId ?? null}::uuid,
                                           ${body.waitlistEntryId ?? null}::uuid,
                                           ${correlationId}::uuid)`,
    );
  });
}

/** Whether the request's key already ran (its stored result is replayed). */
async function isReplay(db: Database, request: RegistrarWrite): Promise<boolean> {
  return withTransactionContext(db, structureContext(request.caller), async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM sis.idempotency_keys k
                          WHERE k.tenant_id = ${HQ_TENANT_ID}::uuid
                            AND k.principal_id = ${request.caller.personId}::uuid
                            AND k.key = ${request.idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}

/** The continuing-study gate for the path's student (compliance, task 29). */
async function continuingStudy(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  programEnrollmentId: string,
): Promise<void> {
  await assertContinuingStudy(
    db,
    {
      context: structureContext(request.caller),
      actor: { type: 'person', id: request.caller.personId },
    },
    { studentId, programEnrollmentId },
  );
}

/** Drops (before the drop deadline) or withdraws (until the last withdrawal date) a course. */
export async function endCourseEnrollment(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  courseEnrollmentId: string,
  action: 'drop' | 'withdraw',
  reasonCode: CourseChangeReason,
): Promise<RegistrationChange> {
  const registration = await existingRegistration(db, request, studentId);
  // The path names the student: an enrollment of another student is 404.
  if (!registration.courseEnrollments.some((row) => row.id === courseEnrollmentId)) {
    throw new NotFoundException();
  }
  return registrarWrite(db, request, studentId, 200, async (tx, correlationId) => {
    await tx.execute(
      // The database names the step `drop_course`: the migration safety
      // check reads a bare `drop` as DDL (as task 22's `drop_deadline`).
      sql`SELECT sis.end_course_enrollment(${courseEnrollmentId}::uuid,
                                           ${action === 'drop' ? 'drop_course' : 'withdraw'},
                                           ${reasonCode}, ${correlationId}::uuid)`,
    );
  });
}

/** Defers a course into a later offering of the same course (through the gate). */
export async function deferCourseEnrollment(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  courseEnrollmentId: string,
  body: DeferCourseEnrollmentRequest,
): Promise<RegistrationChange> {
  const registration = await existingRegistration(db, request, studentId);
  const current = registration.courseEnrollments.find((row) => row.id === courseEnrollmentId);
  if (current === undefined) throw new NotFoundException();
  // The later attempt is a new course enrollment: the gate runs again, for
  // a new key only (a replay never runs it).
  if (!(await isReplay(db, request))) {
    await mapped(() => continuingStudy(db, request, studentId, current.programEnrollmentId));
  }
  return registrarWrite(db, request, studentId, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.defer_course_enrollment(${courseEnrollmentId}::uuid,
                                             ${body.targetOfferingId}::uuid,
                                             ${body.targetSectionId ?? null}::uuid,
                                             ${body.reasonCode}, ${correlationId}::uuid)`,
    );
  });
}

/** Approves a requisites or late-add override for one offering (kept for good). */
export async function approveEnrollmentOverride(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  body: ApproveEnrollmentOverrideRequest,
): Promise<RegistrationChange> {
  await assertProgramEnrollmentOf(db, request, studentId, body.programEnrollmentId);
  return registrarWrite(db, request, studentId, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.approve_enrollment_override(${body.programEnrollmentId}::uuid,
                                                 ${body.courseOfferingId}::uuid, ${body.kind},
                                                 ${body.reasonCode}, ${correlationId}::uuid)`,
    );
  });
}

/** Puts the student on the waitlist of a full offering. */
export async function joinWaitlist(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  body: JoinWaitlistRequest,
): Promise<RegistrationChange> {
  await assertProgramEnrollmentOf(db, request, studentId, body.programEnrollmentId);
  return registrarWrite(db, request, studentId, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.join_course_waitlist(${body.programEnrollmentId}::uuid,
                                          ${body.courseOfferingId}::uuid,
                                          ${body.sectionId ?? null}::uuid, ${correlationId}::uuid)`,
    );
  });
}

/** Takes the student off a waitlist; a held seat goes to the next entry. */
export async function withdrawWaitlistEntry(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  waitlistEntryId: string,
): Promise<RegistrationChange> {
  const registration = await existingRegistration(db, request, studentId);
  if (!registration.waitlistEntries.some((row) => row.id === waitlistEntryId)) {
    throw new NotFoundException();
  }
  return registrarWrite(db, request, studentId, 200, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.withdraw_waitlist_entry(${waitlistEntryId}::uuid, ${correlationId}::uuid)`,
    );
  });
}

/** Places a hold by hand; no hold blocks earned records or learning (FINF-07). */
export function placeHold(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  body: PlaceHoldRequest,
): Promise<RegistrationChange> {
  return registrarWrite(db, request, studentId, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.place_hold(${studentId}::uuid, ${body.holdType}, ${body.reasonCode},
                                ${correlationId}::uuid)`,
    );
  });
}

/** Releases a hold, once. */
export async function releaseHold(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  holdId: string,
  reasonCode: HoldReleaseReason,
): Promise<RegistrationChange> {
  const registration = await existingRegistration(db, request, studentId);
  if (!registration.holds.some((row) => row.id === holdId)) throw new NotFoundException();
  return registrarWrite(db, request, studentId, 200, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.release_hold(${holdId}::uuid, ${reasonCode}, ${correlationId}::uuid)`,
    );
  });
}

/** The program enrollment in the body is the path student's (404 otherwise). */
async function assertProgramEnrollmentOf(
  db: Database,
  request: RegistrarWrite,
  studentId: string,
  programEnrollmentId: string,
): Promise<void> {
  const owner = await mapped(() =>
    withTransactionContext(db, structureContext(request.caller), async (tx) => {
      const result = await tx.execute<{ student_id: string }>(
        sql`SELECT f.student_id::text FROM sis.continuing_study_facts(${programEnrollmentId}::uuid) f`,
      );
      return result.rows[0]?.student_id;
    }),
  );
  if (owner !== studentId) throw new NotFoundException();
}

/**
 * Records the approved transfer credit of one application on the student
 * record (sis.external_credits; CMS-ADM-06, HEF-02, task 56's hand-over),
 * once per approved request; a no-op until the application is enrolled.
 * Called right after an enrollment is created and right after an approval
 * completes, each in a transaction of its own (D9); it never fails its
 * caller: an error is logged by code and the worker's repair copies it.
 */
export async function recordExternalCredits(
  db: Database,
  context: TransactionContext,
  applicationId: string,
): Promise<number | undefined> {
  try {
    return await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ copied: number }>(
        sql`SELECT sis.record_external_credits(${applicationId}::uuid,
                                               ${getCorrelationId() ?? null}::uuid) AS copied`,
      );
      return result.rows[0]?.copied ?? 0;
    });
  } catch (error) {
    logger.warn(
      { code: 'sis.external_credits_deferred', sqlState: sqlStateOf(error).state },
      'External credit deferred to the worker',
    );
    return undefined;
  }
}

/** Approvals read per page of the worker's external-credit repair. */
const EXTERNAL_CREDIT_PAGE = 200;

/**
 * The worker's repair (every 15 minutes): one bounded run over the
 * completed approvals after a cursor, copying what a path missed. Returns
 * the next cursor, or null when the run reached the end (the next starts
 * over).
 */
export async function syncExternalCredits(
  pool: Pick<pg.Pool, 'query'>,
  after: string | null,
): Promise<string | null> {
  let cursor = after;
  for (let page = 0; page < 20; page += 1) {
    const result = await pool.query<{ last_decision_id: string | null; rows_read: number }>(
      `SELECT s.last_decision_id::text, s.rows_read
         FROM sis.sync_external_credits($1::uuid, $2::int) s`,
      [cursor, EXTERNAL_CREDIT_PAGE],
    );
    const row = result.rows[0];
    if (row === undefined || row.rows_read < EXTERNAL_CREDIT_PAGE) return null;
    cursor = row.last_decision_id;
  }
  return cursor;
}

/** Expires waitlist offers and places past their time; the worker's run (every 5 minutes). */
export async function expireWaitlistOffers(pool: Pick<pg.Pool, 'query'>): Promise<number> {
  const result = await pool.query<{ expired: number }>(
    'SELECT sis.expire_waitlist_offers(500) AS expired',
  );
  return result.rows[0]?.expired ?? 0;
}

/**
 * A franchise's active program enrollments, by the tenant that serves them
 * now (task 30: transfers in count, transfers out do not), for the
 * teach-out funding re-check (task 21: a rise above 20% opens a re-check).
 * A count only.
 */
export async function countCurrentEnrollments(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
): Promise<number> {
  const result = await pool.query<{ enrolled: number }>(
    'SELECT sis.current_serving_enrollment_count($1::uuid) AS enrolled',
    [tenantId],
  );
  return result.rows[0]?.enrolled ?? 0;
}
