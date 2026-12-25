import * as z from 'zod';
import { courseOutcomeSchema, licenseSchema, unitSchema } from './refdata-content-schema.js';
import {
  id,
  catalogCode,
  gradeCode,
  subjectCode,
  label,
  positive,
  date,
  jsonObject,
  approvals,
  approvalRef,
} from './refdata-schema-parts.js';

// The schema of curriculum.json (sensitive; Milestone 1 tasks 1, 22, 26 and
// 56), split from refdata-schemas.ts, which holds the other files' schemas.

// ---------------------------------------------------------------------------
// curriculum.json (sensitive)
// ---------------------------------------------------------------------------

const versionStatus = z.enum(['approved', 'retired']);
/** A reference to one version of a coded catalog item. */
export const versionRef = z.strictObject({ code: catalogCode, version: positive });

/** apps/api/refdata/curriculum.json */
export const curriculumFileSchema = z.strictObject({
  approvals,
  creditTypes: z.array(
    z.strictObject({
      code: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
      label: label(200),
      sourceStandard: z.string().max(200),
    }),
  ),
  /**
   * Subjects that group programs for catalog search (task 22b). Optional so
   * a file written before them stays valid (and keeps its approval hash).
   */
  subjects: z.array(z.strictObject({ code: subjectCode, name: label(200) })).optional(),
  gradeSchemes: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      name: label(200),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          status: versionStatus,
          approval: approvalRef,
          /** In order: position = index + 1. */
          bands: z
            .array(
              z.strictObject({
                code: gradeCode,
                minPercentBp: z.int().min(0).max(10_000),
                gradePointsX100: z.int().min(0).max(1_000),
                isPassing: z.boolean(),
                countsInGpa: z.boolean(),
                countsAsAttempted: z.boolean(),
              }),
            )
            .min(1),
        }),
      ),
    }),
  ),
  academicRules: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      versionNo: positive,
      gpaMethod: z.enum(['credit_weighted', 'unweighted']),
      repeatPolicy: z.enum(['best', 'latest', 'average']),
      probationBelowGpaX100: z.int().min(0).max(1_000).nullable(),
      maxCourseAttempts: z.int().min(1).max(10),
      progressionRules: jsonObject,
      status: versionStatus,
      approval: approvalRef,
    }),
  ),
  courses: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      title: label(300),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          creditsX100: z.int().min(0).max(100_000),
          creditType: z.string(),
          /** Optional override of the program's grade scheme. */
          gradeScheme: versionRef.nullable(),
          status: versionStatus,
          approval: approvalRef,
          prerequisites: z.array(
            z.strictObject({
              id,
              groupNo: positive,
              kind: z.enum(['prerequisite', 'corequisite', 'antirequisite']),
              courses: z
                .array(z.strictObject({ course: catalogCode, minGradeCode: gradeCode.nullable() }))
                .min(1),
            }),
          ),
          /**
           * The course content (Milestone 2 task 14): outcomes and units.
           * Optional, so files written before it keep their data hash.
           */
          outcomes: z.array(courseOutcomeSchema).max(50).optional(),
          units: z.array(unitSchema).max(200).optional(),
        }),
      ),
    }),
  ),
  programs: z.array(
    z.strictObject({
      id,
      code: catalogCode,
      name: label(300),
      level: z.enum(['ug', 'pg', 'ce', 'micro']),
      /** The program's subject (task 22b); set once, never changed. */
      subject: subjectCode.optional(),
      awardingBody: label(300),
      versions: z.array(
        z.strictObject({
          id,
          versionNo: positive,
          status: versionStatus,
          totalCreditsX100: z.int().min(0).max(1_000_000),
          creditType: z.string(),
          durationMonths: z.int().min(1).max(120),
          gradeScheme: versionRef,
          academicRules: versionRef,
          effectiveFrom: date,
          approval: approvalRef,
          courses: z.array(
            z.strictObject({
              course: versionRef,
              kind: z.enum(['core', 'elective']),
              recommendedSessionNo: z.int().min(1).max(40).nullable(),
            }),
          ),
          requirements: z.array(
            z.strictObject({
              id,
              parentId: id.nullable(),
              kind: z.enum(['all_of', 'n_of', 'min_credits', 'course_list']),
              minCount: z.int().min(1).max(100).nullable(),
              minCreditsX100: z.int().min(0).max(1_000_000).nullable(),
              minGradeCode: gradeCode.nullable(),
              position: positive,
              /** Course codes the requirement counts. */
              courses: z.array(catalogCode),
            }),
          ),
          /**
           * Entry criteria published in the catalog (CMS-ADM-01; task 22).
           * Optional, so files written before task 22 keep their data hash.
           */
          entryCriteria: z
            .array(
              z.strictObject({
                position: z.int().min(1).max(50),
                kind: z.enum(['academic', 'language', 'age', 'experience', 'other']),
                description: label(1000),
              }),
            )
            .max(50)
            .default([]),
          /** Learning outcomes published in the catalog (CMS-ADM-01; task 22). */
          outcomes: z
            .array(
              z.strictObject({
                code: z.string().regex(/^[A-Z0-9][A-Z0-9_.-]{0,19}$/, 'outcome code'),
                position: z.int().min(1).max(50),
                description: label(1000),
              }),
            )
            .max(50)
            .default([]),
        }),
      ),
    }),
  ),
  /**
   * Eligibility rules per program version (Milestone 1 task 26, CMS-ADM-03):
   * versioned on their own, so a new rule version may follow a program
   * version that already exists. Optional so a file written before them
   * stays valid (and keeps its approval hash).
   */
  eligibilityRules: z
    .array(
      z.strictObject({
        id,
        /** The program version the rule is for. */
        programVersion: versionRef,
        versionNo: positive,
        status: versionStatus,
        effectiveFrom: date,
        approval: approvalRef,
        /** The checks an applicant must pass; the counsellor verifies each. */
        checks: z
          .array(
            z.strictObject({
              code: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'check code'),
              kind: z.enum(['academic', 'language', 'experience', 'other']),
              /** The document kind that evidences it when verified from an upload. */
              evidence: z.enum(['transcript', 'english_test', 'other']),
            }),
          )
          .min(1)
          .max(20),
      }),
    )
    .optional(),
  /**
   * Versioned credit frameworks (Milestone 1 task 56, HEF-02): the workload
   * one credit stands for and the credits of a full-time year, per version
   * of a credit type. Optional so a file written before them stays valid.
   */
  creditFrameworks: z
    .array(
      z.strictObject({
        id,
        creditType: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
        versionNo: positive,
        status: versionStatus,
        effectiveFrom: date,
        /** Hundredths of an hour (ECTS: 25 to 30 hours, so 2500 to 3000). */
        learningHoursPerCreditX100: z.int().min(1).max(1_000_000),
        /** Hundredths of a credit (ECTS: 60, so 6000). */
        fullTimeYearCreditsX100: z.int().min(1).max(1_000_000),
        approval: approvalRef,
      }),
    )
    .optional(),
  /**
   * Licenses of content assets (Milestone 2 task 14, LMS-COURSE-06).
   * Optional so a file written before them stays valid.
   */
  licenses: z.array(licenseSchema).max(500).optional(),
  /**
   * Approved equivalence mappings (Milestone 1 task 56, CMS-ADM-06, HEF-02):
   * a course of another institution, counted in a framework version with at
   * least the minimum credits, is equivalent to one IVU course. A transfer
   * between two frameworks is approved only through such a row; a human
   * approver still decides every request.
   */
  equivalenceMappings: z
    .array(
      z.strictObject({
        id,
        /** One canonical spelling (NFKC, single spaces, trimmed), as the table checks. */
        sourceInstitution: label(200).refine(
          (value) =>
            value === value.normalize('NFKC') &&
            !/[\t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u2800\ufff9-\ufffb]|\p{Default_Ignorable_Code_Point}/u.test(
              value,
            ) &&
            !value.includes('  ') &&
            value === value.trim(),
          'one canonical spelling: NFKC, single spaces, nothing to trim',
        ),
        sourceCourseCode: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$/, 'course code'),
        /** The framework version the source credits are counted in. */
        sourceFramework: z.strictObject({
          creditType: z.string().regex(/^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$/),
          version: positive,
        }),
        minSourceCreditsX100: z.int().min(1).max(100_000),
        /** The IVU course (its code) the course is equivalent to. */
        targetCourse: catalogCode,
        status: versionStatus,
        validFrom: date,
        validTo: date.nullable(),
        approval: approvalRef,
      }),
    )
    .optional(),
});
