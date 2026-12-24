import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { HQ_TENANT_ID, loadCallerAccess, withTransactionContext } from '../../../platform/index.js';
import {
  asOwnerRole,
  selfContext,
  type FakePerson,
} from '../../../platform/db/testing/identity-fixtures.js';
import { asPerson, type DrillFranchise, type DrillWorld } from './drill-world.js';

// The checks the closure drill runs at every phase (Milestone 1 task 53;
// SRS REG-06 "uninterrupted learning and record access", HEF-12 "preserves
// academic record and access", FMS-10): what each student reads of their
// own academic history through the product's read (sis.academic_history(),
// task 67) in self scope, whether their sign-in still works, whether HQ
// serves them through the teach-out links alone, and whether the
// franchise's people still have access. Grades, course results and LMS
// learning do not exist yet; the drill follows the program and course
// enrollments that do (docs/runbooks/franchise-closure.md, gaps).

/** The parts of an academic history the drill follows. */
export interface DrillHistory {
  readonly studentNumber: string | null;
  readonly programs: readonly string[];
  readonly courses: number;
}

interface HistoryDocument {
  readonly studentNumber: string;
  readonly programs: readonly { readonly status: string }[];
  readonly courses: readonly unknown[];
}

function historyOf(document: HistoryDocument | null): DrillHistory {
  return {
    studentNumber: document?.studentNumber ?? null,
    programs: document?.programs.map((program) => program.status) ?? [],
    courses: document?.courses.length ?? 0,
  };
}

/** The student's own academic history (self scope), as GET /v1/students/me/academic-history reads it. */
export async function ownHistory(world: DrillWorld, student: FakePerson): Promise<DrillHistory> {
  const document = await withTransactionContext(
    world.api.writer,
    selfContext(student.personId),
    async (tx) => {
      const result = await tx.execute<{ history: HistoryDocument | null }>(
        sql`SELECT sis.academic_history(${student.personId}::uuid, NULL) AS history`,
      );
      return result.rows[0]?.history ?? null;
    },
  );
  return historyOf(document);
}

/** The student's academic history as the HQ registrar reads it (audited staff read). */
export async function registrarHistory(
  world: DrillWorld,
  student: FakePerson,
): Promise<DrillHistory> {
  const document = await asPerson(world, world.people.registrar, async (tx) => {
    const result = await tx.execute<{ history: HistoryDocument | null }>(
      sql`SELECT sis.academic_history(${student.personId}::uuid, NULL) AS history`,
    );
    return result.rows[0]?.history ?? null;
  });
  return historyOf(document);
}

/** Whether every account of the person is active with no token cut-off. */
export async function signInIntact(world: DrillWorld, person: FakePerson): Promise<boolean> {
  const result = await asOwnerRole(world.db, 'fn_core_identity', (client) =>
    client.query<{ intact: boolean }>(
      `SELECT bool_and(a.tokens_revoked_before IS NULL AND a.status = 'active') AS intact
         FROM core.accounts a WHERE a.person_id = $1`,
      [person.personId],
    ),
  );
  return result.rows[0]?.intact === true;
}

/**
 * The drill's check at every phase: each student reads their own record,
 * active program enrollment and course enrollments, and keeps their sign-in.
 */
export async function expectStudentsKeepAccess(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<void> {
  for (const [index, student] of drill.students.entries()) {
    const history = await ownHistory(world, student);
    expect(history.studentNumber).not.toBeNull();
    expect(history.programs).toEqual(['active']);
    expect(history.courses).toBe(drill.courses[index]);
    expect(await signInIntact(world, student)).toBe(true);
  }
}

/**
 * How many of the drill students' enrollments HQ staff read with HQ alone in
 * scope (no inheritance to the franchise): only the teach-out links give it.
 */
export async function enrollmentsServedByHqAlone(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<number> {
  const ids = `{${drill.students.map((student) => student.personId).join(',')}}`;
  const result = await withTransactionContext(
    world.api.writer,
    { tenantIds: [HQ_TENANT_ID], personId: world.people.registrar.personId, scopeAll: false },
    (tx) =>
      tx.execute<{ n: number }>(
        sql`SELECT count(*)::integer AS n FROM sis.program_enrollments e
             WHERE e.student_id = ANY (${ids}::uuid[])`,
      ),
  );
  return result.rows[0]!.n;
}

async function currentLinks(
  world: DrillWorld,
  drill: DrillFranchise,
  where: { readonly tenants: readonly string[]; readonly reason?: string },
): Promise<number> {
  const result = await asOwnerRole(world.db, 'fn_core_person_links', (client) =>
    client.query<{ n: number }>(
      `SELECT count(*)::integer AS n FROM sis.student_tenant_links l
        WHERE l.student_id = ANY ($1::uuid[]) AND l.tenant_id = ANY ($2::uuid[])
          AND ($3::text IS NULL OR l.reason = $3) AND l.valid_to IS NULL`,
      [drill.students.map((student) => student.personId), where.tenants, where.reason ?? null],
    ),
  );
  return result.rows[0]!.n;
}

/** How many drill students hold a current teach-out link to HQ (the successor, Decisions 18). */
export function teachOutLinksToHq(world: DrillWorld, drill: DrillFranchise): Promise<number> {
  return currentLinks(world, drill, { tenants: [HQ_TENANT_ID], reason: 'teach_out' });
}

/** How many current links the drill students still have to the franchise or its centre. */
export function franchiseLinks(world: DrillWorld, drill: DrillFranchise): Promise<number> {
  return currentLinks(world, drill, { tenants: [drill.franchise, drill.centre] });
}

async function reachesFranchise(world: DrillWorld, drill: DrillFranchise, person: FakePerson) {
  const access = await loadCallerAccess(world.api.writer, person.personId);
  return access.tenantIds.includes(drill.franchise) || access.tenantIds.includes(drill.centre);
}

/** Before the exit case: each franchise person reaches the franchise or its centre and can sign in. */
export async function expectStaffAccessHeld(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<void> {
  for (const person of drill.staff) {
    expect(await reachesFranchise(world, drill, person)).toBe(true);
    expect(await signInIntact(world, person)).toBe(true);
  }
}

/** After the exit case: no franchise person reaches it any more and their sessions are cut off. */
export async function expectStaffAccessEnded(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<void> {
  for (const person of drill.staff) {
    expect(await reachesFranchise(world, drill, person)).toBe(false);
    expect(await signInIntact(world, person)).toBe(false);
  }
}

/** The status and code of an API refusal; fails when the call succeeds. */
export async function problemOf(
  call: Promise<unknown>,
): Promise<{ readonly status: number; readonly code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: unknown };
      return { status: error.getStatus(), code: typeof body === 'object' ? body.code : body };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}
