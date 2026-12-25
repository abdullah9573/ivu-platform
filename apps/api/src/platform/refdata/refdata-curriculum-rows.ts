import { RefdataFileError } from './refdata-files.js';
import type { RefdataSet } from './refdata-schemas.js';
import type { AddRow, ApprovalFields } from './refdata-rows.js';
import { contentRows } from './refdata-content-rows.js';

// The curriculum rows of a validated file set (03 §2.5; Milestone 1 tasks 1,
// 22, 26 and 56), split from refdata-rows.ts: files name related rows by
// readable codes (a course code and version), and the maps below turn them
// into the fixed UUIDs the database stores (D23). Rows are added in
// dependency order, so each foreign key holds row by row.

type Curriculum = RefdataSet['curriculum'];
type ProgramVersion = Curriculum['programs'][number]['versions'][number];

/** The ids the curriculum's rows name each other by, keyed `code@version`. */
interface CurriculumIds {
  readonly schemeVersionId: Map<string, string>;
  readonly rulesVersionId: Map<string, string>;
  readonly courseId: Map<string, string>;
  readonly courseVersionId: Map<string, string>;
  readonly programVersionId: Map<string, string>;
}

/** Credit types, subjects, grade schemes and academic rules. */
function gradingRows(
  curriculum: Curriculum,
  ids: CurriculumIds,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): void {
  const { schemeVersionId, rulesVersionId } = ids;
  for (const type of curriculum.creditTypes) {
    add('curriculum.credit_types', {
      code: type.code,
      label: type.label,
      source_standard: type.sourceStandard,
    });
  }
  for (const subject of curriculum.subjects ?? []) {
    add('curriculum.subjects', { code: subject.code, name: subject.name });
  }
  for (const scheme of curriculum.gradeSchemes) {
    add('curriculum.grade_schemes', { id: scheme.id, code: scheme.code, name: scheme.name });
    for (const version of scheme.versions) {
      schemeVersionId.set(`${scheme.code}@${version.versionNo}`, version.id);
      add('curriculum.grade_scheme_versions', {
        id: version.id,
        grade_scheme_id: scheme.id,
        version_no: version.versionNo,
        status: version.status,
        ...approvedCurriculum(version.approval),
      });
      version.bands.forEach((band, index) => {
        add('curriculum.grade_scheme_bands', {
          grade_scheme_version_id: version.id,
          code: band.code,
          min_percent_bp: band.minPercentBp,
          grade_points_x100: band.gradePointsX100,
          is_passing: band.isPassing,
          counts_in_gpa: band.countsInGpa,
          counts_as_attempted: band.countsAsAttempted,
          position: index + 1,
        });
      });
    }
  }
  for (const rules of curriculum.academicRules) {
    rulesVersionId.set(`${rules.code}@${rules.versionNo}`, rules.id);
    add('curriculum.academic_rules_versions', {
      id: rules.id,
      code: rules.code,
      version_no: rules.versionNo,
      gpa_method: rules.gpaMethod,
      repeat_policy: rules.repeatPolicy,
      probation_below_gpa_x100: rules.probationBelowGpaX100,
      max_course_attempts: rules.maxCourseAttempts,
      progression_rules: rules.progressionRules,
      status: rules.status,
      ...approvedCurriculum(rules.approval),
    });
  }
}

/** Courses, their versions and prerequisites. */
function courseRows(
  curriculum: Curriculum,
  ids: CurriculumIds,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): void {
  const { schemeVersionId, courseId, courseVersionId } = ids;
  for (const course of curriculum.courses) {
    add('curriculum.courses', { id: course.id, code: course.code, title: course.title });
    for (const version of course.versions) {
      courseVersionId.set(`${course.code}@${version.versionNo}`, version.id);
      add('curriculum.course_versions', {
        id: version.id,
        course_id: course.id,
        version_no: version.versionNo,
        credits_x100: version.creditsX100,
        credit_type: version.creditType,
        grade_scheme_version_id:
          version.gradeScheme === null
            ? null
            : schemeVersionId.get(`${version.gradeScheme.code}@${version.gradeScheme.version}`)!,
        status: version.status,
        ...approvedCurriculum(version.approval),
      });
      for (const group of version.prerequisites) {
        add('curriculum.prerequisite_groups', {
          id: group.id,
          course_version_id: version.id,
          group_no: group.groupNo,
          kind: group.kind,
        });
        for (const prerequisite of group.courses) {
          add('curriculum.prerequisite_courses', {
            group_id: group.id,
            course_id: courseId.get(prerequisite.course)!,
            min_grade_code: prerequisite.minGradeCode,
          });
        }
      }
    }
  }
}

/** A program version's courses, requirements, entry criteria and outcomes. */
function versionDetailRows(version: ProgramVersion, ids: CurriculumIds, add: AddRow): void {
  const { courseId, courseVersionId } = ids;
  for (const entry of version.courses) {
    add('curriculum.program_version_courses', {
      program_version_id: version.id,
      course_version_id: courseVersionId.get(`${entry.course.code}@${entry.course.version}`)!,
      kind: entry.kind,
      recommended_session_no: entry.recommendedSessionNo,
    });
  }
  // Parents before children: the foreign key is checked per row.
  const ordered = orderRequirements(version.requirements);
  for (const requirement of ordered) {
    add('curriculum.program_requirements', {
      id: requirement.id,
      program_version_id: version.id,
      parent_id: requirement.parentId,
      kind: requirement.kind,
      min_count: requirement.minCount,
      min_credits_x100: requirement.minCreditsX100,
      min_grade_code: requirement.minGradeCode,
      position: requirement.position,
    });
    for (const code of requirement.courses) {
      add('curriculum.requirement_courses', {
        requirement_id: requirement.id,
        course_id: courseId.get(code)!,
      });
    }
  }
  // The catalog facts of the version (CMS-ADM-01; task 22).
  for (const criterion of version.entryCriteria) {
    add('curriculum.program_entry_criteria', {
      program_version_id: version.id,
      position: criterion.position,
      kind: criterion.kind,
      description: criterion.description,
    });
  }
  for (const outcome of version.outcomes) {
    add('curriculum.program_outcomes', {
      program_version_id: version.id,
      code: outcome.code,
      description: outcome.description,
      position: outcome.position,
    });
  }
}

/** Programs and their versions, with each version's details. */
function programRows(
  curriculum: Curriculum,
  ids: CurriculumIds,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): void {
  const { schemeVersionId, rulesVersionId, programVersionId } = ids;
  for (const program of curriculum.programs) {
    add('curriculum.programs', {
      id: program.id,
      code: program.code,
      name: program.name,
      level: program.level,
      subject_code: program.subject ?? null,
      awarding_body: program.awardingBody,
    });
    for (const version of program.versions) {
      programVersionId.set(`${program.code}@${version.versionNo}`, version.id);
      add('curriculum.program_versions', {
        id: version.id,
        program_id: program.id,
        version_no: version.versionNo,
        status: version.status,
        total_credits_x100: version.totalCreditsX100,
        credit_type: version.creditType,
        duration_months: version.durationMonths,
        grade_scheme_version_id: schemeVersionId.get(
          `${version.gradeScheme.code}@${version.gradeScheme.version}`,
        )!,
        academic_rules_version_id: rulesVersionId.get(
          `${version.academicRules.code}@${version.academicRules.version}`,
        )!,
        effective_from: version.effectiveFrom,
        ...approvedCurriculum(version.approval),
      });
      versionDetailRows(version, ids, add);
    }
  }
}

/** Eligibility rules, credit frameworks and equivalence mappings, after what they name. */
function admissionRuleRows(
  curriculum: Curriculum,
  ids: CurriculumIds,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): void {
  const { courseId, programVersionId } = ids;
  // Eligibility rules (CMS-ADM-03; task 26), after their program versions.
  for (const rule of curriculum.eligibilityRules ?? []) {
    add('curriculum.eligibility_rule_versions', {
      id: rule.id,
      program_version_id: programVersionId.get(
        `${rule.programVersion.code}@${rule.programVersion.version}`,
      )!,
      version_no: rule.versionNo,
      status: rule.status,
      effective_from: rule.effectiveFrom,
      checks: rule.checks,
      ...approvedCurriculum(rule.approval),
    });
  }

  // Credit frameworks and equivalence mappings (HEF-02; task 56), after the
  // credit types and courses.
  const frameworkId = new Map<string, string>();
  for (const framework of curriculum.creditFrameworks ?? []) {
    frameworkId.set(`${framework.creditType}@${framework.versionNo}`, framework.id);
    add('curriculum.credit_framework_versions', {
      id: framework.id,
      credit_type: framework.creditType,
      version_no: framework.versionNo,
      status: framework.status,
      effective_from: framework.effectiveFrom,
      learning_hours_per_credit_x100: framework.learningHoursPerCreditX100,
      full_time_year_credits_x100: framework.fullTimeYearCreditsX100,
      ...approvedCurriculum(framework.approval),
    });
  }
  for (const mapping of curriculum.equivalenceMappings ?? []) {
    add('curriculum.equivalence_mappings', {
      id: mapping.id,
      source_institution: mapping.sourceInstitution,
      source_course_code: mapping.sourceCourseCode,
      source_framework_version_id: frameworkId.get(
        `${mapping.sourceFramework.creditType}@${mapping.sourceFramework.version}`,
      )!,
      min_source_credits_x100: mapping.minSourceCreditsX100,
      target_course_id: courseId.get(mapping.targetCourse)!,
      status: mapping.status,
      valid_from: mapping.validFrom,
      valid_to: mapping.validTo,
      ...approvedCurriculum(mapping.approval),
    });
  }
}

/** Every curriculum table's rows, in dependency order; returns the program version ids for the compliance rows. */
export function curriculumRows(
  set: RefdataSet,
  add: AddRow,
  approvalFields: (records: Curriculum['approvals'], id: string) => ApprovalFields,
): { readonly programVersionId: ReadonlyMap<string, string> } {
  const curriculum = set.curriculum;
  const approvedCurriculum = (id: string) => approvalFields(curriculum.approvals, id);
  const ids: CurriculumIds = {
    schemeVersionId: new Map<string, string>(),
    rulesVersionId: new Map<string, string>(),
    courseId: new Map(curriculum.courses.map((course) => [course.code, course.id])),
    courseVersionId: new Map<string, string>(),
    programVersionId: new Map<string, string>(),
  };
  gradingRows(curriculum, ids, add, approvedCurriculum);
  courseRows(curriculum, ids, add, approvedCurriculum);
  programRows(curriculum, ids, add, approvedCurriculum);
  admissionRuleRows(curriculum, ids, add, approvedCurriculum);
  contentRows(curriculum, ids.programVersionId, add, approvedCurriculum);
  return { programVersionId: ids.programVersionId };
}

function orderRequirements<T extends { readonly id: string; readonly parentId: string | null }>(
  requirements: readonly T[],
): T[] {
  const ordered: T[] = [];
  const placed = new Set<string>();
  let pending = [...requirements];
  while (pending.length > 0) {
    const ready = pending.filter((r) => r.parentId === null || placed.has(r.parentId));
    if (ready.length === 0) {
      throw new RefdataFileError(['curriculum.json: program requirements form a cycle']);
    }
    for (const requirement of ready) {
      ordered.push(requirement);
      placed.add(requirement.id);
    }
    pending = pending.filter((r) => !placed.has(r.id));
  }
  return ordered;
}
