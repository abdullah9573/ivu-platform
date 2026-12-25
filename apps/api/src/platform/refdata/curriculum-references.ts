import { checkContentReferences } from './content-references.js';
import type { ReferenceContext } from './reference-context.js';

// The cross references of curriculum.json (rule 3 of refdata-files.ts):
// grade schemes, academic rules, courses, programs, eligibility rules,
// credit frameworks and equivalence mappings; the course content's are in
// content-references.ts.

/** What the later checks need from the curriculum: its program versions. */
export interface CurriculumFacts {
  readonly programVersions: ReadonlyMap<string, { level: string; awardingBody: string }>;
}

/** Grade schemes: unique versions and bands, each approved. Returns the bands by version. */
function checkGradeSchemes(ctx: ReferenceContext): Map<string, Set<string>> {
  const { set, unique, needApproval } = ctx;
  const curriculum = set.curriculum;
  const schemeVersions = new Map<string, Set<string>>();
  for (const scheme of curriculum.gradeSchemes) {
    unique(
      'curriculum.json',
      `${scheme.code} version`,
      scheme.versions.map((v) => String(v.versionNo)),
    );
    for (const version of scheme.versions) {
      needApproval(
        'curriculum',
        `grade scheme ${scheme.code} v${version.versionNo}`,
        version.approval,
      );
      const codes = version.bands.map((band) => band.code);
      unique('curriculum.json', `${scheme.code} v${version.versionNo} band`, codes);
      schemeVersions.set(`${scheme.code}@${version.versionNo}`, new Set(codes));
    }
  }
  unique(
    'curriculum.json',
    'grade scheme',
    curriculum.gradeSchemes.map((scheme) => scheme.code),
  );
  return schemeVersions;
}

/** Academic rules: approved and unique by version. Returns the known versions. */
function checkAcademicRules(ctx: ReferenceContext): Set<string> {
  const { set, unique, needApproval } = ctx;
  const rulesVersions = new Set<string>();
  for (const rules of set.curriculum.academicRules) {
    needApproval('curriculum', `academic rules ${rules.code} v${rules.versionNo}`, rules.approval);
    rulesVersions.add(`${rules.code}@${rules.versionNo}`);
  }
  unique('curriculum.json', 'academic rules version', [
    ...set.curriculum.academicRules.map((r) => `${r.code}@${r.versionNo}`),
  ]);
  return rulesVersions;
}

/** The facts each course and program check reads. */
interface CatalogFacts {
  readonly creditTypes: ReadonlySet<string>;
  readonly schemeVersions: ReadonlyMap<string, Set<string>>;
  readonly courses: ReadonlySet<string>;
}

/** Courses: unique, approved, with known credit types, schemes and prerequisites. */
function checkCourses(ctx: ReferenceContext, facts: CatalogFacts): Set<string> {
  const { set, unique, needApproval, problem } = ctx;
  const courseVersions = new Set<string>();
  unique(
    'curriculum.json',
    'course',
    set.curriculum.courses.map((course) => course.code),
  );
  for (const course of set.curriculum.courses) {
    unique(
      'curriculum.json',
      `${course.code} version`,
      course.versions.map((v) => String(v.versionNo)),
    );
    for (const version of course.versions) {
      const name = `course ${course.code} v${version.versionNo}`;
      courseVersions.add(`${course.code}@${version.versionNo}`);
      needApproval('curriculum', name, version.approval);
      if (!facts.creditTypes.has(version.creditType))
        problem(`curriculum.json: ${name} names unknown credit type`);
      if (
        version.gradeScheme !== null &&
        !facts.schemeVersions.has(`${version.gradeScheme.code}@${version.gradeScheme.version}`)
      ) {
        problem(`curriculum.json: ${name} names an unknown grade scheme version`);
      }
      unique(
        'curriculum.json',
        `${name} prerequisite group`,
        version.prerequisites.map((g) => String(g.groupNo)),
      );
      for (const group of version.prerequisites) {
        for (const prerequisite of group.courses) {
          if (!facts.courses.has(prerequisite.course)) {
            problem(`curriculum.json: ${name} needs unknown course ${prerequisite.course}`);
          }
          if (prerequisite.course === course.code) problem(`curriculum.json: ${name} needs itself`);
        }
      }
    }
  }
  return courseVersions;
}

type ProgramVersion = ReferenceContext['set']['curriculum']['programs'][number]['versions'][number];

/** One program version's requirements, entry criteria and outcomes. */
function checkProgramContent(
  ctx: ReferenceContext,
  name: string,
  version: ProgramVersion,
  courses: ReadonlySet<string>,
): void {
  const { unique, problem } = ctx;
  unique(
    'curriculum.json',
    `${name} course`,
    version.courses.map((entry) => entry.course.code),
  );
  const requirementIds = new Set(version.requirements.map((requirement) => requirement.id));
  for (const requirement of version.requirements) {
    if (requirement.parentId !== null && !requirementIds.has(requirement.parentId)) {
      problem(`curriculum.json: ${name} requirement ${requirement.id} has an unknown parent`);
    }
    for (const code of requirement.courses) {
      if (!courses.has(code))
        problem(`curriculum.json: ${name} requirement names unknown course ${code}`);
    }
  }
  unique(
    'curriculum.json',
    `${name} entry criterion position`,
    version.entryCriteria.map((criterion) => String(criterion.position)),
  );
  unique(
    'curriculum.json',
    `${name} outcome`,
    version.outcomes.map((outcome) => outcome.code),
  );
  unique(
    'curriculum.json',
    `${name} outcome position`,
    version.outcomes.map((outcome) => String(outcome.position)),
  );
}

/** One program version: approved, with known credit type, scheme, rules and courses. */
function checkProgramVersion(
  ctx: ReferenceContext,
  name: string,
  version: ProgramVersion,
  facts: CatalogFacts & { rulesVersions: ReadonlySet<string>; courseVersions: ReadonlySet<string> },
): void {
  const { needApproval, problem } = ctx;
  needApproval('curriculum', name, version.approval);
  if (!facts.creditTypes.has(version.creditType))
    problem(`curriculum.json: ${name} names unknown credit type`);
  if (!facts.schemeVersions.has(`${version.gradeScheme.code}@${version.gradeScheme.version}`)) {
    problem(`curriculum.json: ${name} names an unknown grade scheme version`);
  }
  if (!facts.rulesVersions.has(`${version.academicRules.code}@${version.academicRules.version}`)) {
    problem(`curriculum.json: ${name} names an unknown academic rules version`);
  }
  for (const entry of version.courses) {
    if (!facts.courseVersions.has(`${entry.course.code}@${entry.course.version}`)) {
      problem(`curriculum.json: ${name} names an unknown course version ${entry.course.code}`);
    }
  }
  checkProgramContent(ctx, name, version, facts.courses);
}

/** Subjects and programs. Returns the program versions. */
function checkPrograms(
  ctx: ReferenceContext,
  facts: CatalogFacts & { rulesVersions: ReadonlySet<string>; courseVersions: ReadonlySet<string> },
): Map<string, { level: string; awardingBody: string }> {
  const { set, unique, problem } = ctx;
  const curriculum = set.curriculum;
  const programVersions = new Map<string, { level: string; awardingBody: string }>();
  const subjects = new Set((curriculum.subjects ?? []).map((subject) => subject.code));
  unique(
    'curriculum.json',
    'subject',
    (curriculum.subjects ?? []).map((subject) => subject.code),
  );
  unique(
    'curriculum.json',
    'program',
    curriculum.programs.map((program) => program.code),
  );
  for (const program of curriculum.programs) {
    if (program.subject !== undefined && !subjects.has(program.subject)) {
      problem(`curriculum.json: program ${program.code} names unknown subject ${program.subject}`);
    }
    unique(
      'curriculum.json',
      `${program.code} version`,
      program.versions.map((v) => String(v.versionNo)),
    );
    for (const version of program.versions) {
      const name = `program ${program.code} v${version.versionNo}`;
      programVersions.set(`${program.code}@${version.versionNo}`, program);
      checkProgramVersion(ctx, name, version, facts);
    }
  }
  return programVersions;
}

/**
 * Eligibility rules (task 26): each names a known program version, its
 * version numbers and check codes are unique, and it is approved.
 */
function checkEligibilityRules(
  ctx: ReferenceContext,
  programVersions: ReadonlyMap<string, unknown>,
): void {
  const { set, unique, needApproval, problem } = ctx;
  const rules = set.curriculum.eligibilityRules ?? [];
  unique(
    'curriculum.json',
    'eligibility rule version',
    rules.map(
      (rule) => `${rule.programVersion.code}@${rule.programVersion.version}#${rule.versionNo}`,
    ),
  );
  for (const rule of rules) {
    const name = `eligibility rule ${rule.programVersion.code} v${rule.programVersion.version} #${rule.versionNo}`;
    needApproval('curriculum', name, rule.approval);
    if (!programVersions.has(`${rule.programVersion.code}@${rule.programVersion.version}`)) {
      problem(`curriculum.json: ${name} names an unknown program version`);
    }
    unique(
      'curriculum.json',
      `${name} check`,
      rule.checks.map((check) => check.code),
    );
  }
}

/**
 * Credit frameworks and equivalence mappings (task 56, HEF-02): each
 * framework names a known credit type, once per version; each mapping
 * names a known framework version and course, with an end after its start.
 */
function checkEquivalence(ctx: ReferenceContext, facts: CatalogFacts): void {
  const { set, unique, needApproval, problem } = ctx;
  const frameworks = set.curriculum.creditFrameworks ?? [];
  unique(
    'curriculum.json',
    'credit framework version',
    frameworks.map((framework) => `${framework.creditType}@${framework.versionNo}`),
  );
  const frameworkVersions = new Set<string>();
  for (const framework of frameworks) {
    const name = `credit framework ${framework.creditType} v${framework.versionNo}`;
    needApproval('curriculum', name, framework.approval);
    if (!facts.creditTypes.has(framework.creditType)) {
      problem(`curriculum.json: ${name} names an unknown credit type`);
    }
    frameworkVersions.add(`${framework.creditType}@${framework.versionNo}`);
  }
  for (const mapping of set.curriculum.equivalenceMappings ?? []) {
    const name = `equivalence mapping ${mapping.id}`;
    needApproval('curriculum', name, mapping.approval);
    if (
      !frameworkVersions.has(
        `${mapping.sourceFramework.creditType}@${mapping.sourceFramework.version}`,
      )
    ) {
      problem(`curriculum.json: ${name} names an unknown credit framework version`);
    }
    if (!facts.courses.has(mapping.targetCourse)) {
      problem(`curriculum.json: ${name} names an unknown course`);
    }
    if (mapping.validTo !== null && mapping.validTo <= mapping.validFrom) {
      problem(`curriculum.json: ${name} ends before it starts`);
    }
  }
}

/** Every cross reference of curriculum.json, in file order. */
export function checkCurriculumReferences(ctx: ReferenceContext): CurriculumFacts {
  const curriculum = ctx.set.curriculum;
  const creditTypes = new Set(curriculum.creditTypes.map((type) => type.code));
  ctx.unique(
    'curriculum.json',
    'credit type',
    curriculum.creditTypes.map((type) => type.code),
  );
  const schemeVersions = checkGradeSchemes(ctx);
  const rulesVersions = checkAcademicRules(ctx);
  const courses = new Set(curriculum.courses.map((course) => course.code));
  const facts = { creditTypes, schemeVersions, courses };
  const courseVersions = checkCourses(ctx, facts);
  const programVersions = checkPrograms(ctx, { ...facts, rulesVersions, courseVersions });
  checkEligibilityRules(ctx, programVersions);
  checkEquivalence(ctx, facts);
  checkContentReferences(ctx);
  return { programVersions };
}
