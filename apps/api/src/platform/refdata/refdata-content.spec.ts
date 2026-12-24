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

  it('fails a language variant with another classification than its original (AI-TEACH-08)', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      const variant = structuredClone(assets(fix)[3]!);
      variant['id'] = '019b2a01-0000-7000-8000-0000000007e0';
      variant['language'] = 'ar';
      variant['classification'] = 'learning';
      variant['variantOf'] = assets(fix)[3]!['id'];
      assets(fix).push(variant);
    });
    expect(problemsOf(prod, fix)).toEqual([
      expect.stringContaining('must keep the classification of its original'),
    ]);
  });

  it('fails a language variant whose original is in another unit', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      const units = contentVersion(fix)['units'] as Json[];
      const second = structuredClone(units[0]!);
      second['id'] = '019b2a01-0000-7000-8000-0000000007e1';
      second['weekNo'] = 2;
      second['position'] = 2;
      second['activities'] = [];
      const variant = structuredClone(assets(fix)[1]!);
      variant['id'] = '019b2a01-0000-7000-8000-0000000007e2';
      second['assets'] = [variant];
      units.push(second);
      assets(fix).splice(1, 1);
    });
    expect(problemsOf(prod, fix)).toEqual([
      expect.stringContaining('is a variant of no other asset of its unit'),
    ]);
  });

  it('fails a learning asset under a restricted license and a restricted one under an open license', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      assets(fix)[2]!['license'] = 'example-open';
      assets(fix)[0]!['license'] = 'example-restricted';
      assets(fix)[1]!['license'] = 'example-restricted';
    });
    expect(problemsOf(prod, fix)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('is restricted under a open license'),
        expect.stringContaining('is learning under a restricted license'),
      ]),
    );
  });

  it('fails a repeated license id and a repeated mapping', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      const licenses = fix['curriculum.json']['licenses'] as Json[];
      licenses[1]!['id'] = licenses[0]!['id'];
      const outcome = (contentVersion(fix)['outcomes'] as Json[])[0]!;
      const targets = outcome['programOutcomes'] as Json[];
      targets.push(structuredClone(targets[0]!));
    });
    expect(problemsOf(prod, fix)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('license id'),
        expect.stringContaining('outcome CLO1 mapping'),
      ]),
    );
  });

  it('fails an assessed outcome mapped only to a program that does not list the course (LMS-COURSE-01)', async () => {
    const { prod, fix } = await committed();
    changed(fix, () => {
      const programs = fix['curriculum.json']['programs'] as Json[];
      const version = (programs[0]!['versions'] as Json[])[1]!;
      version['courses'] = (version['courses'] as Json[]).filter(
        (entry) => (entry['course'] as Json)['code'] !== 'EX101',
      );
      for (const requirement of version['requirements'] as Json[]) {
        requirement['courses'] = (requirement['courses'] as string[]).filter(
          (code) => code !== 'EX101',
        );
      }
    });
    expect(problemsOf(prod, fix)).toEqual(
      expect.arrayContaining([expect.stringContaining('assessed outcome CLO1 maps to no outcome')]),
    );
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
