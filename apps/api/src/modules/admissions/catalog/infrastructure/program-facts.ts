import type { PublicCatalogEntryDetail } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The curriculum facts the catalog publishes (Milestone 1 task 22;
// CMS-ADM-01): name, level, duration, credits, the catalog version and its
// effective date, entry criteria, learning outcomes and courses. Curriculum
// is kind R reference data with no module of its own yet, so admissions
// reads its tables directly, each read in a transaction of its own (D9),
// as the enrollment gate does (task 16). HQ approves all of it (FMS-09).

/** The facts of a program version the catalog list shows. */
export interface ProgramVersionFacts {
  readonly programVersionId: string;
  readonly programId: string;
  readonly code: string;
  readonly name: string;
  readonly level: 'ug' | 'pg' | 'ce' | 'micro';
  readonly versionNo: number;
  readonly effectiveFrom: string;
  readonly durationMonths: number;
  readonly totalCreditsX100: number;
  readonly creditType: string;
}

/** The facts of the named program versions, by id; unknown ids are absent. */
export function readProgramVersionFacts(
  db: Database,
  context: TransactionContext,
  programVersionIds: readonly string[],
): Promise<Map<string, ProgramVersionFacts>> {
  return withTransactionContext(db, context, async (tx) => {
    const facts = new Map<string, ProgramVersionFacts>();
    if (programVersionIds.length === 0) return facts;
    const result = await tx.execute<{
      id: string;
      program_id: string;
      code: string;
      name: string;
      level: ProgramVersionFacts['level'];
      version_no: number;
      effective_from: string;
      duration_months: number;
      total_credits_x100: number;
      credit_type: string;
    }>(
      sql`SELECT v.id::text, p.id::text AS program_id, p.code, p.name, p.level, v.version_no,
                 v.effective_from::text, v.duration_months, v.total_credits_x100, v.credit_type
            FROM curriculum.program_versions v
            JOIN curriculum.programs p ON p.id = v.program_id
           WHERE v.id = ANY (${`{${programVersionIds.join(',')}}`}::uuid[])`,
    );
    for (const row of result.rows) {
      facts.set(row.id, {
        programVersionId: row.id,
        programId: row.program_id,
        code: row.code,
        name: row.name,
        level: row.level,
        versionNo: row.version_no,
        effectiveFrom: row.effective_from,
        durationMonths: row.duration_months,
        totalCreditsX100: row.total_credits_x100,
        creditType: row.credit_type,
      });
    }
    return facts;
  });
}

/** What the program page adds: entry criteria, outcomes and courses, in their order. */
export type ProgramPageFacts = Pick<
  PublicCatalogEntryDetail,
  'entryCriteria' | 'outcomes' | 'courses'
>;

/** The program page facts of a version. */
export function readProgramPageFacts(
  db: Database,
  context: TransactionContext,
  programVersionId: string,
): Promise<ProgramPageFacts> {
  return withTransactionContext(db, context, async (tx) => {
    const criteria = await tx.execute<{
      position: number;
      kind: ProgramPageFacts['entryCriteria'][number]['kind'];
      description: string;
    }>(
      sql`SELECT c.position, c.kind, c.description FROM curriculum.program_entry_criteria c
           WHERE c.program_version_id = ${programVersionId}::uuid ORDER BY c.position`,
    );
    const outcomes = await tx.execute<{ code: string; description: string }>(
      sql`SELECT o.code, o.description FROM curriculum.program_outcomes o
           WHERE o.program_version_id = ${programVersionId}::uuid ORDER BY o.position`,
    );
    const courses = await tx.execute<{
      code: string;
      title: string;
      kind: 'core' | 'elective';
      recommended_session_no: number | null;
      credits_x100: number;
    }>(
      sql`SELECT c.code, c.title, pc.kind, pc.recommended_session_no, cv.credits_x100
            FROM curriculum.program_version_courses pc
            JOIN curriculum.course_versions cv ON cv.id = pc.course_version_id
            JOIN curriculum.courses c ON c.id = cv.course_id
           WHERE pc.program_version_id = ${programVersionId}::uuid
           ORDER BY pc.recommended_session_no NULLS LAST, c.code`,
    );
    return {
      entryCriteria: criteria.rows.map((row) => ({
        position: row.position,
        kind: row.kind,
        description: row.description,
      })),
      outcomes: outcomes.rows.map((row) => ({ code: row.code, description: row.description })),
      courses: courses.rows.map((row) => ({
        code: row.code,
        title: row.title,
        kind: row.kind,
        recommendedSessionNo: row.recommended_session_no,
        creditsX100: row.credits_x100,
      })),
    };
  });
}
