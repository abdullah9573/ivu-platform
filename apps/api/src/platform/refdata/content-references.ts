import type { ReferenceContext } from './reference-context.js';

// The cross references of the course content in curriculum.json (Milestone
// 2 task 14; rule 3 of refdata-files.ts; LMS-COURSE-01, LMS-COURSE-06,
// AI-TEACH-08, D17): licenses are approved and named once; every asset names
// a known license and language, and its classification matches the license
// (learning under an open license, restricted under a restricted one); a
// language variant names another original asset of the same course version,
// in another language, with the same classification; outcome codes,
// positions, mappings and content ids are unique; an assessed outcome maps
// to at least one outcome of an approved program version that lists the
// course. The database checks the license, variant and trace rules again.

type Curriculum = ReferenceContext['set']['curriculum'];
type CourseVersion = Curriculum['courses'][number]['versions'][number];
type Unit = NonNullable<CourseVersion['units']>[number];
type License = NonNullable<Curriculum['licenses']>[number];

/** Per `PROGRAM@version`: its outcome codes, the course codes it lists, and whether it is approved. */
interface ProgramOutcomeFacts {
  readonly outcomes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly courses: ReadonlyMap<string, ReadonlySet<string>>;
  readonly approved: ReadonlySet<string>;
}

function programOutcomeFacts(curriculum: Curriculum): ProgramOutcomeFacts {
  const outcomes = new Map<string, Set<string>>();
  const courses = new Map<string, Set<string>>();
  const approved = new Set<string>();
  for (const program of curriculum.programs) {
    for (const version of program.versions) {
      const key = `${program.code}@${version.versionNo}`;
      outcomes.set(key, new Set(version.outcomes.map((outcome) => outcome.code)));
      // Listed directly or in a requirement's course list (the database reads both).
      courses.set(
        key,
        new Set([
          ...version.courses.map((entry) => entry.course.code),
          ...version.requirements.flatMap((requirement) => requirement.courses),
        ]),
      );
      if (version.status === 'approved') approved.add(key);
    }
  }
  return { outcomes, courses, approved };
}

/** Licenses: approved, codes and ids unique. Returns them by code. */
function checkLicenses(ctx: ReferenceContext): Map<string, License> {
  const licenses = ctx.set.curriculum.licenses ?? [];
  ctx.unique(
    'curriculum.json',
    'license',
    licenses.map((license) => license.code),
  );
  ctx.unique(
    'curriculum.json',
    'license id',
    licenses.map((license) => license.id),
  );
  for (const license of licenses) {
    ctx.needApproval('curriculum', `license ${license.code}`, license.approval);
  }
  return new Map(licenses.map((license) => [license.code, license]));
}

/** One outcome's mappings: known targets, none twice; true when one traces (LMS-COURSE-01). */
function outcomeTraced(
  ctx: ReferenceContext,
  where: string,
  course: string,
  outcome: NonNullable<CourseVersion['outcomes']>[number],
  facts: ProgramOutcomeFacts,
): boolean {
  let traced = false;
  const targets = outcome.programOutcomes.map(
    (target) => `${target.program.code}@${target.program.version} ${target.code}`,
  );
  ctx.unique('curriculum.json', `${where} mapping`, targets);
  for (const target of outcome.programOutcomes) {
    const key = `${target.program.code}@${target.program.version}`;
    if (facts.outcomes.get(key)?.has(target.code) !== true) {
      ctx.problem(
        `curriculum.json: ${where} maps to unknown program outcome ${key} ${target.code}`,
      );
    } else if (facts.approved.has(key) && facts.courses.get(key)?.has(course) === true) {
      traced = true;
    }
  }
  return traced;
}

/** A course version's outcomes: unique, and an assessed one traces to approved curriculum. */
function checkOutcomes(
  ctx: ReferenceContext,
  course: { readonly code: string; readonly name: string },
  version: CourseVersion,
  facts: ProgramOutcomeFacts,
): void {
  const outcomes = version.outcomes ?? [];
  ctx.unique(
    'curriculum.json',
    `${course.name} outcome`,
    outcomes.map((o) => o.code),
  );
  ctx.unique(
    'curriculum.json',
    `${course.name} outcome position`,
    outcomes.map((o) => String(o.position)),
  );
  for (const outcome of outcomes) {
    const where = `${course.name} outcome ${outcome.code}`;
    if (outcomeTraced(ctx, where, course.code, outcome, facts) || !outcome.assessed) continue;
    ctx.problem(
      `curriculum.json: ${course.name} assessed outcome ${outcome.code} maps to no outcome of an approved program version that lists the course (LMS-COURSE-01)`,
    );
  }
}

/** One unit's activities and assets: positions unique, licenses and languages known and fitting. */
function checkUnit(
  ctx: ReferenceContext,
  name: string,
  unit: Unit,
  known: {
    readonly licenses: ReadonlyMap<string, License>;
    readonly languages: ReadonlySet<string>;
  },
): void {
  const where = `${name} unit ${unit.id}`;
  ctx.unique(
    'curriculum.json',
    `${where} activity position`,
    unit.activities.map((a) => String(a.position)),
  );
  for (const asset of unit.assets) {
    const license = known.licenses.get(asset.license);
    if (license === undefined) {
      ctx.problem(
        `curriculum.json: ${where} asset ${asset.id} names unknown license ${asset.license}`,
      );
    } else if (
      (asset.classification === 'learning' && license.restriction !== 'open') ||
      (asset.classification === 'restricted' && license.restriction !== 'restricted')
    ) {
      // A learning asset may be embedded for the tutor (D17), so it must not
      // outlive a restricted license; LMS-COURSE-06.
      ctx.problem(
        `curriculum.json: ${where} asset ${asset.id} is ${asset.classification} under a ${license.restriction} license`,
      );
    }
    if (!known.languages.has(asset.language)) {
      ctx.problem(
        `curriculum.json: ${where} asset ${asset.id} names unknown language ${asset.language}`,
      );
    }
  }
}

/** Language variants: another original asset of the version, other language, same classification. */
function checkVariants(ctx: ReferenceContext, name: string, units: readonly Unit[]): void {
  const assets = new Map(units.flatMap((unit) => unit.assets).map((asset) => [asset.id, asset]));
  for (const asset of assets.values()) {
    if (asset.variantOf === null) continue;
    const original = assets.get(asset.variantOf);
    if (original === undefined || original.id === asset.id) {
      ctx.problem(
        `curriculum.json: ${name} asset ${asset.id} is a variant of no other asset of the version`,
      );
    } else if (original.language === asset.language || original.variantOf !== null) {
      ctx.problem(
        `curriculum.json: ${name} asset ${asset.id} must vary the language of an original asset`,
      );
    } else if (original.classification !== asset.classification) {
      // A translated exam item is still an exam item (AI-TEACH-08, D17).
      ctx.problem(
        `curriculum.json: ${name} asset ${asset.id} must keep the classification of its original`,
      );
    }
  }
}

/** Every cross reference of the course content; ids are unique across all versions. */
export function checkContentReferences(ctx: ReferenceContext): void {
  const curriculum = ctx.set.curriculum;
  const facts = programOutcomeFacts(curriculum);
  const known = {
    licenses: checkLicenses(ctx),
    languages: new Set(ctx.set.ref.languages.map((language) => language.code)),
  };
  const ids: string[] = [];
  for (const course of curriculum.courses) {
    for (const version of course.versions) {
      const name = `course ${course.code} v${version.versionNo}`;
      const units = version.units ?? [];
      checkOutcomes(ctx, { code: course.code, name }, version, facts);
      ctx.unique(
        'curriculum.json',
        `${name} unit position`,
        units.map((u) => String(u.position)),
      );
      for (const unit of units) {
        checkUnit(ctx, name, unit, known);
        ids.push(unit.id, ...unit.activities.map((a) => a.id), ...unit.assets.map((a) => a.id));
      }
      checkVariants(ctx, name, units);
    }
  }
  ctx.unique('curriculum.json', 'content id', ids);
}
