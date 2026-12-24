import {
  approvedDataHash,
  readRefdataFiles,
  REFDATA_FIXTURES_DIR,
  RefdataFileError,
  validateRefdata,
} from './refdata-files.js';
import { refdataRows } from './refdata-rows.js';
import type { RefdataFileName } from './refdata-schemas.js';

// The course content in curriculum.json (Milestone 2 task 14; data model
// 2.5; LMS-COURSE-01, LMS-COURSE-06): an asset without a license or a
// classification fails the schema, the cross references hold, an assessed
// outcome traces to an approved program outcome, and the rows keep their
// fixed ids. The fixture file holds a new EX101 version with content.

type Json = Record<string, unknown>;
type Files = Record<RefdataFileName, Json>;

const EX101_V2 = '019b2a01-0000-7000-8000-000000000701';

async function committed(): Promise<{ prod: Files; fix: Files }> {
  return {
    prod: structuredClone((await readRefdataFiles()) as Files),
    fix: structuredClone((await readRefdataFiles(REFDATA_FIXTURES_DIR)) as Files),
  };
}

function problemsOf(prod: Files, fix: Files): readonly string[] {
  try {
    validateRefdata(prod, fix);
  } catch (error) {
    if (error instanceof RefdataFileError) return error.problems;
    throw error;
  }
  return [];
}

/** The fixture EX101 v2 in a copy of the files, to change in one test. */
function contentVersion(fix: Files): Json {
  const courses = fix['curriculum.json']['courses'] as Json[];
  const versions = courses.flatMap((course) => course['versions'] as Json[]);
  return versions.find((version) => version['id'] === EX101_V2)!;
}

function firstUnit(fix: Files): Json {
  return (contentVersion(fix)['units'] as Json[])[0]!;
}

function assets(fix: Files): Json[] {
  return firstUnit(fix)['assets'] as Json[];
}

/** Changes the fixture curriculum and covers it with a new fixture approval. */
function changed(fix: Files, change: () => void): Files {
  change();
  const file = fix['curriculum.json'];
  (file['approvals'] as Json[]).push({
    id: 'fixture-content-test',
    summary: 'Example change for a test',
    preparedBy: 'lead_agent',
    approver: 'test_fixture',
    pullRequest: 1,
    dataSha256: approvedDataHash(file),
  });
  return fix;
}

describe('course content in curriculum.json (M2-14)', () => {
  it('accepts the committed files with the fixture content', async () => {
    const { prod, fix } = await committed();
    expect(problemsOf(prod, fix)).toEqual([]);
  });

  it.each(['license', 'classification'])('fails an asset without its %s', async (field) => {
    const { prod, fix } = await committed();
    changed(fix, () => delete assets(fix)[0]![field]);
    expect(problemsOf(prod, fix).some((problem) => problem.includes(field))).toBe(true);
  });

  it('fails an asset that names an unknown license or language', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      assets(fix)[0]!['license'] = 'example-missing';
      assets(fix)[2]!['language'] = 'xx';
    });
    expect(problemsOf(prod, fix)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('unknown license example-missing'),
        expect.stringContaining('unknown language xx'),
      ]),
    );
  });

  it('fails a language variant in the language of its original', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => (assets(fix)[1]!['language'] = 'en'));
    expect(problemsOf(prod, fix)).toEqual([
      expect.stringContaining('must vary the language of an original asset'),
    ]);
  });

  it('fails an assessed outcome that traces to no approved program outcome (LMS-COURSE-01)', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      const outcomes = contentVersion(fix)['outcomes'] as Json[];
      outcomes[1]!['assessed'] = true;
      outcomes[0]!['programOutcomes'] = [
        { program: { code: 'EX-CERT', version: 2 }, code: 'PLO9' },
      ];
    });
    expect(problemsOf(prod, fix)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('maps to unknown program outcome EX-CERT@2 PLO9'),
        expect.stringContaining('assessed outcome CLO1 maps to no outcome'),
        expect.stringContaining('assessed outcome CLO2 maps to no outcome'),
      ]),
    );
  });

  it('derives the content rows with fixed ids, originals before their language variants', async () => {
    const { prod, fix } = await committed();
    const rows = refdataRows(validateRefdata(prod, fix).set);
    const assetIds = (rows.get('curriculum.content_assets') ?? []).map((row) => row['id']);
    expect(assetIds.indexOf('019b2a01-0000-7000-8000-000000000730')).toBeLessThan(
      assetIds.indexOf('019b2a01-0000-7000-8000-000000000731'),
    );
    expect(rows.get('curriculum.outcome_mappings')).toEqual([
      {
        course_version_id: EX101_V2,
        course_outcome_code: 'CLO1',
        program_version_id: '019b2a01-0000-7000-8000-000000000412',
        program_outcome_code: 'PLO1',
      },
    ]);
    expect(rows.get('curriculum.licenses')?.map((row) => row['approval_ref'])).toEqual([
      'fixture',
      'fixture',
    ]);
  });
});
