import { BadRequestException } from '@nestjs/common';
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
  /** The HQ subject (task 22b), or null when HQ has not set one. */
  readonly subject: { readonly code: string; readonly name: string } | null;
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
      subject_code: string | null;
      subject_name: string | null;
      version_no: number;
      effective_from: string;
      duration_months: number;
      total_credits_x100: number;
      credit_type: string;
    }>(
      sql`SELECT v.id::text, p.id::text AS program_id, p.code, p.name, p.level,
                 p.subject_code, s.name AS subject_name, v.version_no,
                 v.effective_from::text, v.duration_months, v.total_credits_x100, v.credit_type
            FROM curriculum.program_versions v
            JOIN curriculum.programs p ON p.id = v.program_id
            LEFT JOIN curriculum.subjects s ON s.code = p.subject_code
           WHERE v.id = ANY (${`{${programVersionIds.join(',')}}`}::uuid[])`,
    );
    for (const row of result.rows) {
      facts.set(row.id, {
        programVersionId: row.id,
        programId: row.program_id,
        code: row.code,
        name: row.name,
        level: row.level,
        subject:
          row.subject_code === null || row.subject_name === null
            ? null
            : { code: row.subject_code, name: row.subject_name },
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

/**
 * The curriculum side of the public catalog filters (task 22b): level,
 * subject and the words of the program name. Values within a filter are
 * OR-ed, filters AND-ed; an empty list matches nothing.
 */
export interface ProgramFilter {
  readonly levels?: readonly ProgramVersionFacts['level'][];
  readonly subjects?: readonly string[];
  /** Lower-case runs of letters and digits (catalogSearchWords), each a word prefix. */
  readonly words?: readonly string[];
}

/** True when the filter names anything the curriculum must resolve. */
export function hasProgramFilter(filter: ProgramFilter): boolean {
  return filter.levels !== undefined || filter.subjects !== undefined || filter.words !== undefined;
}

/** The most program versions one filter resolves to (the catalog reader's own cap). */
export const MAX_FILTERED_PROGRAM_VERSIONS = 5000;

/**
 * The ids of every program version (approved or retired: a shown entry may
 * sell a retired one) whose program matches the filter. Every value is a
 * bound parameter; the words become a prefix tsquery built only from
 * letters and digits (`comp:* & scien:*`), so no input reaches tsquery
 * syntax, and the expression matches the index programs_name_search_idx.
 */
export function findProgramVersionIds(
  db: Database,
  context: TransactionContext,
  filter: ProgramFilter,
): Promise<string[]> {
  return withTransactionContext(db, context, async (tx) => {
    const words = filter.words?.filter((word) => /^[\p{L}\p{N}]+$/u.test(word));
    // A search with no usable word matches nothing (fail closed), never everything.
    if (words !== undefined && words.length === 0) return [];
    const query = words === undefined ? null : words.map((word) => `${word}:*`).join(' & ');
    const result = await tx.execute<{ id: string }>(
      sql`SELECT v.id::text
            FROM curriculum.program_versions v
            JOIN curriculum.programs p ON p.id = v.program_id
           WHERE (${filter.levels === undefined}::boolean
                  OR p.level = ANY (${`{${(filter.levels ?? []).join(',')}}`}::text[]))
             AND (${filter.subjects === undefined}::boolean
                  OR p.subject_code = ANY (${`{${(filter.subjects ?? []).join(',')}}`}::text[]))
             AND (${query}::text IS NULL
                  OR to_tsvector('simple'::regconfig, p.name)
                     @@ to_tsquery('simple'::regconfig, ${query}::text))
           ORDER BY v.id
           LIMIT ${MAX_FILTERED_PROGRAM_VERSIONS + 1}`,
    );
    // Never a cut list shown as complete: a filter wider than the cap is
    // refused, so a page never hides a match (domain review of task 22b).
    if (result.rows.length > MAX_FILTERED_PROGRAM_VERSIONS) {
      throw new BadRequestException({ code: 'admissions.filter_too_broad' });
    }
    return result.rows.map((row) => row.id);
  });
}

/**
 * HQ's subjects that at least one program belongs to, by name, each with
 * the program versions of its programs (task 22b). The public filter keeps
 * only the subjects with an entry the public list shows.
 */
export function readProgramSubjects(
  db: Database,
  context: TransactionContext,
): Promise<{ code: string; name: string; programVersionIds: string[] }[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ code: string; name: string; versions: string[] }>(
      sql`SELECT s.code, s.name, array_agg(v.id::text ORDER BY v.id) AS versions
            FROM curriculum.subjects s
            JOIN curriculum.programs p ON p.subject_code = s.code
            JOIN curriculum.program_versions v ON v.program_id = p.id
           GROUP BY s.code, s.name
           ORDER BY s.name, s.code
           LIMIT 200`,
    );
    return result.rows.map((row) => ({
      code: row.code,
      name: row.name,
      programVersionIds: row.versions,
    }));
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
