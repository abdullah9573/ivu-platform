import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { HQ_TENANT_ID, loadCallerAccess, withTransactionContext } from '../../../platform/index.js';
import { asOwnerRole, type FakePerson } from '../../../platform/db/testing/identity-fixtures.js';
import { asPerson, type DrillFranchise, type DrillWorld } from './drill-world.js';

// The checks the closure drill runs at every phase (Milestone 1 task 53;
// SRS REG-06 "uninterrupted learning and record access", HEF-12 "preserves
// academic record and access", FMS-10): what each student reads of their
// own record in self scope (D4), whether their sign-in still works, whether
// HQ serves them, and whether the franchise's people still have access.

/** What a student reads of their own record: their number and their enrollments' statuses. */
export async function ownRecord(
  world: DrillWorld,
  student: FakePerson,
): Promise<{ readonly number: string | null; readonly enrollments: readonly string[] }> {
  return withTransactionContext(
    world.api.writer,
    { tenantIds: [], personId: student.personId, scopeAll: false },
    async (tx) => {
      const number = await tx.execute<{ student_number: string }>(
        sql`SELECT s.student_number FROM sis.students s
             WHERE s.student_id = ${student.personId}::uuid`,
      );
      const enrollments = await tx.execute<{ status: string }>(
        sql`SELECT e.status FROM sis.program_enrollments e
             WHERE e.student_id = ${student.personId}::uuid`,
      );
      return {
        number: number.rows[0]?.student_number ?? null,
        enrollments: enrollments.rows.map((row) => row.status),
      };
    },
  );
}

/** Whether every account of the student is active with no token cut-off. */
export async function signInIntact(world: DrillWorld, student: FakePerson): Promise<boolean> {
  const result = await asOwnerRole(world.db, 'fn_core_identity', (client) =>
    client.query<{ intact: boolean }>(
      `SELECT bool_and(a.tokens_revoked_before IS NULL AND a.status = 'active') AS intact
         FROM core.accounts a WHERE a.person_id = $1`,
      [student.personId],
    ),
  );
  return result.rows[0]?.intact === true;
}

/** The drill's check at every phase: each student keeps their record, study and sign-in. */
export async function expectStudentsKeepAccess(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<void> {
  for (const student of drill.students) {
    const record = await ownRecord(world, student);
    expect(record.number).not.toBeNull();
    expect(record.enrollments).toEqual(['active']);
    expect(await signInIntact(world, student)).toBe(true);
  }
}

/** How many of the drill students' enrollments the HQ registrar reads (HQ scope, not all-tenant). */
export async function enrollmentsServedByHq(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<number> {
  const ids = `{${drill.students.map((student) => student.personId).join(',')}}`;
  const result = await asPerson(world, world.people.registrar, (tx) =>
    tx.execute<{ n: number }>(
      sql`SELECT count(*)::integer AS n FROM sis.program_enrollments e
           WHERE e.student_id = ANY (${ids}::uuid[])`,
    ),
  );
  return result.rows[0]!.n;
}

/** How many drill students hold a current teach-out link to HQ (the successor, Decisions 18). */
export async function teachOutLinksToHq(world: DrillWorld, drill: DrillFranchise): Promise<number> {
  const ids = drill.students.map((student) => student.personId);
  const result = await asOwnerRole(world.db, 'fn_core_person_links', (client) =>
    client.query<{ n: number }>(
      `SELECT count(*)::integer AS n FROM sis.student_tenant_links l
        WHERE l.student_id = ANY ($1::uuid[]) AND l.tenant_id = $2 AND l.reason = 'teach_out'
          AND l.valid_to IS NULL`,
      [ids, HQ_TENANT_ID],
    ),
  );
  return result.rows[0]!.n;
}

/** The franchise's people reach neither the franchise nor its centre any more. */
export async function expectStaffAccessEnded(
  world: DrillWorld,
  drill: DrillFranchise,
): Promise<void> {
  for (const person of drill.staff) {
    const access = await loadCallerAccess(world.api.writer, person.personId);
    expect(access.tenantIds).not.toContain(drill.franchise);
    expect(access.tenantIds).not.toContain(drill.centre);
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
