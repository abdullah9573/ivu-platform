import type {
  OwnProgramEnrollment,
  OwnStudentRecord,
  ProgramEnrollmentStatus,
} from '@ivu/contracts';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readIntakeFacts } from '../../academic-structure/application/intake-facts.js';

// The student's own record (Milestone 1 task 28; SRS CMS-SIS-01 "verify
// student cannot view another record", FMS-08, REG-06). Every read runs in
// the student's self scope (no tenant, D4): the academic policy shows only
// their own rows, whatever id is asked for, and a suspended or closed
// franchise never hides them (no policy reads a tenant's status).

const logger = new Logger('Sis');

/** The self-scope transaction of a person: their own rows only. */
function selfScope(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

interface StudentRow extends Record<string, unknown> {
  student_number: string;
  first_enrolled_ms: number;
}

interface EnrollmentRow extends Record<string, unknown> {
  id: string;
  status: ProgramEnrollmentStatus;
  started_on: string;
  completed_on: string | null;
  program_version_id: string;
  intake_id: string;
}

interface ProgramRow extends Record<string, unknown> {
  id: string;
  code: string;
  name: string;
  version_no: number;
}

/** Whether the person has a student record (the `student` self role of GET /v1/me). */
export async function isStudent(db: Database, personId: string): Promise<boolean> {
  return withTransactionContext(db, selfScope(personId), async (tx) => {
    const result = await tx.execute<{ found: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM sis.students s
                          WHERE s.student_id = ${personId}::uuid) AS found`,
    );
    return result.rows[0]?.found === true;
  });
}

/**
 * The program facts of the given versions. The curriculum is global
 * reference data (kind R) with no module of its own yet, read in a
 * transaction of its own (D9), as the gate does.
 */
async function readProgramFacts(
  db: Database,
  context: TransactionContext,
  versionIds: readonly string[],
): Promise<Map<string, ProgramRow>> {
  return withTransactionContext(db, context, async (tx) => {
    const found = new Map<string, ProgramRow>();
    if (versionIds.length === 0) return found;
    const result = await tx.execute<ProgramRow>(
      sql`SELECT v.id::text, p.code, p.name, v.version_no
            FROM curriculum.program_versions v
            JOIN curriculum.programs p ON p.id = v.program_id
           WHERE v.id = ANY (${`{${versionIds.join(',')}}`}::uuid[])`,
    );
    for (const row of result.rows) found.set(row.id, row);
    return found;
  });
}

/** One of the student's program enrollments with its program and cohort. */
function toOwnEnrollment(
  row: EnrollmentRow,
  program: ProgramRow,
  cohort: { readonly sessionName: string; readonly startsOn: string; readonly endsOn: string },
): OwnProgramEnrollment {
  return {
    id: row.id,
    status: row.status,
    startedOn: row.started_on,
    completedOn: row.completed_on,
    program: {
      programVersionId: row.program_version_id,
      code: program.code,
      name: program.name,
      versionNo: program.version_no,
    },
    cohort: {
      intakeId: row.intake_id,
      sessionName: cohort.sessionName,
      startsOn: cohort.startsOn,
      endsOn: cohort.endsOn,
    },
  };
}

/**
 * The signed-in person's own student record with their program enrollments,
 * each with the program version it keeps and its cohort, or undefined when
 * they have none.
 */
export async function readOwnStudentRecord(
  db: Database,
  personId: string,
): Promise<OwnStudentRecord | undefined> {
  const context = selfScope(personId);
  const own = await withTransactionContext(db, context, async (tx) => {
    // The first enrollment the student sees of their own (app_api never
    // reads sis.students.first_enrolled_at: franchise staff use the same
    // role, task 25).
    const student = await tx.execute<StudentRow>(
      sql`SELECT s.student_number,
                 (SELECT (extract(epoch FROM min(e.created_at)) * 1000)::float8
                    FROM sis.program_enrollments e
                   WHERE e.student_id = s.student_id) AS first_enrolled_ms
            FROM sis.students s WHERE s.student_id = ${personId}::uuid`,
    );
    if (student.rows[0] === undefined) return undefined;
    const enrollments = await tx.execute<EnrollmentRow>(
      sql`SELECT e.id::text, e.status, e.started_on::text, e.completed_on::text,
                 e.program_version_id::text, e.intake_id::text
            FROM sis.program_enrollments e
           WHERE e.student_id = ${personId}::uuid
           ORDER BY e.created_at, e.id`,
    );
    return { student: student.rows[0], enrollments: enrollments.rows };
  });
  if (own === undefined) return undefined;
  const programs = await readProgramFacts(db, context, [
    ...new Set(own.enrollments.map((row) => row.program_version_id)),
  ]);
  const cohorts = await readIntakeFacts(db, context, [
    ...new Set(own.enrollments.map((row) => row.intake_id)),
  ]);
  const enrollments: OwnProgramEnrollment[] = [];
  for (const row of own.enrollments) {
    const program = programs.get(row.program_version_id);
    const cohort = cohorts.get(row.intake_id);
    // Both are history that is never deleted; a missing one is a data error,
    // logged by code (the enrollment id names no person).
    if (program === undefined || cohort === undefined) {
      logger.error({ code: 'sis.enrollment_facts_missing', enrollmentId: row.id }, 'Data error');
      continue;
    }
    enrollments.push(toOwnEnrollment(row, program, cohort));
  }
  return {
    studentId: personId,
    studentNumber: own.student.student_number,
    firstEnrolledAt: new Date(own.student.first_enrolled_ms).toISOString(),
    enrollments,
  };
}
