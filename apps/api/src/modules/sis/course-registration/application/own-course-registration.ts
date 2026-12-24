import type { AddCourseEnrollmentRequest, JoinWaitlistRequest } from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import { assertContinuingStudy } from '../../../compliance/index.js';
import {
  courseProblem,
  readOwnRegistration,
  registrationIn,
  type RegistrationChange,
} from './course-registration.js';

// A student's own course changes (Milestone 1 task 29b; SRS CMS-SIS-03;
// owner decision 2026-12-24, role catalog approval m1-owner-role-additions;
// migrations 20261231600200 to 20261231600600): add (or take up an offered
// seat), drop, withdraw, and join or leave a waitlist. The route is a self
// rule (`sis.enrolment.change_own`); everything runs in the student's self
// scope (D4), and the definers check again that the catalog's student role
// holds the code and that the program enrollment, course enrollment or
// place is the caller's own (another student's answers 404). The rules are
// the registrar's (task 29): the add window, drop deadline and last
// withdrawal date, requisites, attempts, seats, the waitlist queue and the
// continuing-study gate for a new course (milestone rule "Enrollment only
// through the gate"), but never an override: a student needing a late add
// or a requisites waiver goes to the registrar, as for deferrals and holds.
// One Idempotency-Key per step on the HQ tenant in sis's own key table, as
// the student's letter requests (D13). No hold is read (FINF-07).

/** A student's own write: who they are and the request's key. */
export interface OwnCourseWrite {
  readonly personId: string;
  readonly idempotency: IdempotencyRequest;
}

function selfContext(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw courseProblem(error);
  }
}

/** Whether the request's key already ran (its stored result is replayed). */
async function isReplay(db: Database, write: OwnCourseWrite): Promise<boolean> {
  return withTransactionContext(db, selfContext(write.personId), async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM sis.idempotency_keys k
                          WHERE k.tenant_id = ${HQ_TENANT_ID}::uuid
                            AND k.principal_id = ${write.personId}::uuid
                            AND k.key = ${write.idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}

/**
 * Runs one self step at most once per key, then answers the student's own
 * registration as it is now (a replay reads it again).
 */
async function ownWrite(
  db: Database,
  write: OwnCourseWrite,
  statusCode: 200 | 201,
  step: (tx: ContextTransaction, correlationId: string | null) => Promise<void>,
): Promise<RegistrationChange> {
  return mapped(async () => {
    const outcome = await executeIdempotent(
      db,
      selfContext(write.personId),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: write.personId },
      async (tx) => {
        await step(tx, getCorrelationId() ?? null);
        const value = await registrationIn(tx, write.personId);
        if (value === undefined) throw new NotFoundException();
        return {
          result: { statusCode, resourceType: 'sis.student', resourceId: write.personId },
          value,
        };
      },
      { keySchema: 'sis' },
    );
    const value = outcome.replayed ? await readOwnRegistration(db, write.personId) : outcome.value;
    if (value === undefined) throw new NotFoundException();
    return { outcome, value };
  });
}

/**
 * Adds (or repeats) one of the student's own courses: the continuing-study
 * gate for a new key (its own transactions, audited on refusal), then the
 * self definer in the keyed step.
 */
export async function addOwnCourseEnrollment(
  db: Database,
  write: OwnCourseWrite,
  body: AddCourseEnrollmentRequest,
): Promise<RegistrationChange> {
  if (!(await isReplay(db, write))) {
    await mapped(() =>
      assertContinuingStudy(
        db,
        { context: selfContext(write.personId), actor: { type: 'person', id: write.personId } },
        { studentId: write.personId, programEnrollmentId: body.programEnrollmentId },
      ),
    );
  }
  return ownWrite(db, write, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.add_own_course_enrollment(${body.programEnrollmentId}::uuid,
                                               ${body.courseOfferingId}::uuid,
                                               ${body.sectionId ?? null}::uuid,
                                               ${body.waitlistEntryId ?? null}::uuid,
                                               ${correlationId}::uuid)`,
    );
  });
}

/**
 * Ends one of the student's own courses: `drop` before the drop deadline (no
 * attempt counted), `withdraw` from then until the last withdrawal date.
 */
export async function endOwnCourseEnrollment(
  db: Database,
  write: OwnCourseWrite,
  courseEnrollmentId: string,
  action: 'drop' | 'withdraw',
): Promise<RegistrationChange> {
  return ownWrite(db, write, 200, async (tx, correlationId) => {
    await tx.execute(
      // `drop_course`: the migration safety check reads a bare `drop` as DDL.
      sql`SELECT sis.end_own_course_enrollment(${courseEnrollmentId}::uuid,
                                               ${action === 'drop' ? 'drop_course' : 'withdraw'},
                                               ${correlationId}::uuid)`,
    );
  });
}

/** Puts the student on the waitlist of a full offering, within the add window. */
export async function joinOwnWaitlist(
  db: Database,
  write: OwnCourseWrite,
  body: JoinWaitlistRequest,
): Promise<RegistrationChange> {
  return ownWrite(db, write, 201, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.join_own_course_waitlist(${body.programEnrollmentId}::uuid,
                                              ${body.courseOfferingId}::uuid,
                                              ${body.sectionId ?? null}::uuid,
                                              ${correlationId}::uuid)`,
    );
  });
}

/** Takes the student off one of their own waitlist places; a held seat goes on. */
export async function leaveOwnWaitlist(
  db: Database,
  write: OwnCourseWrite,
  waitlistEntryId: string,
): Promise<RegistrationChange> {
  return ownWrite(db, write, 200, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT sis.withdraw_own_waitlist_entry(${waitlistEntryId}::uuid,
                                                 ${correlationId}::uuid)`,
    );
  });
}
