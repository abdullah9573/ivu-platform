import type { ReferenceContext } from './reference-context.js';

// The cross references of the course content in curriculum.json (Milestone
// 2 task 14; rule 3 of refdata-files.ts; LMS-COURSE-01, LMS-COURSE-06):
// licenses are approved and named once; every asset names a known license
// and language; a language variant names another asset of the same course
// version in another language; outcome codes, positions and content ids are
// unique; an assessed outcome maps to at least one outcome of an approved
// program version (the database checks it again at commit).

type Curriculum = ReferenceContext['set']['curriculum'];
type CourseVersion = Curriculum['courses'][number]['versions'][number];
type Unit = NonNullable<CourseVersion['units']>[number];

/** Program outcome codes by `PROGRAM@version`, and whether each version is approved. */
interface ProgramOutcomeFacts {
  readonly outcomes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly approved: ReadonlySet<string>;
}

function programOutcomeFacts(curriculum: Curriculum): ProgramOutcomeFacts {
  const outcomes = new Map<string, Set<string>>();
  const approved = new Set<string>();
  for (const program of curriculum.programs) {
    for (const version of program.versions) {
      const key = `${program.code}@${version.versionNo}`;
      outcomes.set(key, new Set(version.outcomes.map((outcome) => outcome.code)));
      if (version.status === 'approved') approved.add(key);
    }
  }
  return { outcomes, approved };
}

/** Licenses: approved, codes and ids unique. Returns the known codes. */
function checkLicenses(ctx: ReferenceContext): Set<string> {
  const licenses = ctx.set.curriculum.licenses ?? [];
  ctx.unique(
    'curriculum.json',
    'license',
    licenses.map((license) => license.code),
  );
  for (const license of licenses) {
    ctx.needApproval('curriculum', `license ${license.code}`, license.approval);
  }
  return new Set(licenses.map((license) => license.code));
}

/** A course version's outcomes: unique, and an assessed one traces to an approved program outcome. */
function checkOutcomes(
  ctx: ReferenceContext,
  name: string,
  version: CourseVersion,
  facts: ProgramOutcomeFacts,
): void {
  const outcomes = version.outcomes ?? [];
  ctx.unique(
    'curriculum.json',
    `${name} outcome`,
    outcomes.map((o) => o.code),
  );
  ctx.unique(
    'curriculum.json',
    `${name} outcome position`,
    outcomes.map((o) => String(o.position)),
  );
  for (const outcome of outcomes) {
    let traced = false;
    for (const target of outcome.programOutcomes) {
      const key = `${target.program.code}@${target.program.version}`;
      if (facts.outcomes.get(key)?.has(target.code) !== true) {
        ctx.problem(
          `curriculum.json: ${name} outcome ${outcome.code} maps to unknown program outcome ${key} ${target.code}`,
        );
      } else if (facts.approved.has(key)) {
        traced = true;
      }
    }
    if (outcome.assessed && !traced) {
      ctx.problem(
        `curriculum.json: ${name} assessed outcome ${outcome.code} maps to no outcome of an approved program version (LMS-COURSE-01)`,
      );
    }
  }
}

/** One unit's activities and assets: positions unique, licenses and languages known. */
function checkUnit(
  ctx: ReferenceContext,
  name: string,
  unit: Unit,
  known: { readonly licenses: ReadonlySet<string>; readonly languages: ReadonlySet<string> },
): void {
  const where = `${name} unit ${unit.id}`;
  ctx.unique(
    'curriculum.json',
    `${where} activity position`,
    unit.activities.map((a) => String(a.position)),
  );
  for (const asset of unit.assets) {
    if (!known.licenses.has(asset.license)) {
      ctx.problem(
        `curriculum.json: ${where} asset ${asset.id} names unknown license ${asset.license}`,
      );
    }
    if (!known.languages.has(asset.language)) {
      ctx.problem(
        `curriculum.json: ${where} asset ${asset.id} names unknown language ${asset.language}`,
      );
    }
  }
}

/** Language variants: the original is another asset of the version, in another language, not a variant itself. */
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
      checkOutcomes(ctx, name, version, facts);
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
