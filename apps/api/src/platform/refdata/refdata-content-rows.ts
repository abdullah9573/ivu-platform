import type { RefdataSet } from './refdata-schemas.js';
import type { AddRow, ApprovalFields } from './refdata-rows.js';

// The course content rows of curriculum.json (Milestone 2 task 14; data
// model 2.5; LMS-COURSE-01, LMS-COURSE-06): licenses, and per course
// version its outcomes, outcome mappings, units, activities and assets.
// Files name licenses and program versions by code; here they become the
// fixed ids the database stores (D23). The cross references are checked
// before (content-references.ts), so every lookup here finds its row.

type Curriculum = RefdataSet['curriculum'];
type CourseVersion = Curriculum['courses'][number]['versions'][number];
type Unit = NonNullable<CourseVersion['units']>[number];

/** Licenses of content assets, each approved on its own. */
function licenseRows(
  curriculum: Curriculum,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): Map<string, string> {
  const licenseId = new Map<string, string>();
  for (const license of curriculum.licenses ?? []) {
    licenseId.set(license.code, license.id);
    add('curriculum.licenses', {
      id: license.id,
      code: license.code,
      holder: license.holder,
      terms: license.terms,
      restriction: license.restriction,
      expires_on: license.expiresOn,
      ...approvedCurriculum(license.approval),
    });
  }
  return licenseId;
}

/** A course version's outcomes and the program outcomes they serve. */
function outcomeRows(
  version: CourseVersion,
  programVersionId: ReadonlyMap<string, string>,
  add: AddRow,
): void {
  for (const outcome of version.outcomes ?? []) {
    add('curriculum.course_outcomes', {
      course_version_id: version.id,
      code: outcome.code,
      description: outcome.description,
      cognitive_level: outcome.cognitiveLevel,
      assessed: outcome.assessed,
      position: outcome.position,
    });
    for (const target of outcome.programOutcomes) {
      add('curriculum.outcome_mappings', {
        course_version_id: version.id,
        course_outcome_code: outcome.code,
        program_version_id: programVersionId.get(
          `${target.program.code}@${target.program.version}`,
        )!,
        program_outcome_code: target.code,
      });
    }
  }
}

/** A unit, its activities and its assets (originals before their language variants). */
function unitRows(
  version: CourseVersion,
  unit: Unit,
  licenseId: ReadonlyMap<string, string>,
  add: AddRow,
): void {
  add('curriculum.units', {
    id: unit.id,
    course_version_id: version.id,
    week_no: unit.weekNo,
    position: unit.position,
    title: unit.title,
  });
  for (const activity of unit.activities) {
    add('curriculum.activities', {
      id: activity.id,
      course_version_id: version.id,
      unit_id: unit.id,
      kind: activity.kind,
      title: activity.title,
      position: activity.position,
    });
  }
  // A variant names its original by a foreign key checked per row.
  const ordered = [...unit.assets].sort(
    (a, b) => Number(a.variantOf !== null) - Number(b.variantOf !== null),
  );
  for (const asset of ordered) {
    add('curriculum.content_assets', {
      id: asset.id,
      course_version_id: version.id,
      unit_id: unit.id,
      kind: asset.kind,
      classification: asset.classification,
      license_id: licenseId.get(asset.license)!,
      language: asset.language,
      title: asset.title,
      file_id: asset.fileId,
      mux_asset_id: asset.muxAssetId,
      has_captions: asset.hasCaptions,
      has_transcript: asset.hasTranscript,
      variant_of: asset.variantOf,
    });
  }
}

/** Every content table's rows; needs the program version ids of the curriculum rows. */
export function contentRows(
  curriculum: Curriculum,
  programVersionId: ReadonlyMap<string, string>,
  add: AddRow,
  approvedCurriculum: (id: string) => ApprovalFields,
): void {
  const licenseId = licenseRows(curriculum, add, approvedCurriculum);
  for (const course of curriculum.courses) {
    for (const version of course.versions) {
      outcomeRows(version, programVersionId, add);
      for (const unit of version.units ?? []) unitRows(version, unit, licenseId, add);
    }
  }
}
