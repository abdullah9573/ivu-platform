import type pg from 'pg';
import { MIGRATOR_ROLE } from '../db/roles.js';
import { connect } from '../db/testing/test-database.js';

// The course content model in the database (Milestone 2 task 14; data model
// 2.5; LMS-COURSE-01, LMS-COURSE-06). The migrated `ivu` database holds the
// committed reference data with the fake fixture rows. Every write here runs
// in a transaction that is rolled back, so the shared database is unchanged.

const EX101_V2 = '019b2a01-0000-7000-8000-000000000701';
const EX101 = '019b2a01-0000-7000-8000-000000000301';
const EX_CERT_V2 = '019b2a01-0000-7000-8000-000000000412';
const OPEN_LICENSE = '019b2a01-0000-7000-8000-000000000740';
const RESTRICTED_LICENSE = '019b2a01-0000-7000-8000-000000000741';
const NEW_VERSION = '019b2a01-0000-7000-8000-0000000007f0';
const NEW_UNIT = '019b2a01-0000-7000-8000-0000000007f2';
const NEW_COURSE = '019b2a01-0000-7000-8000-0000000007f9';

/** The error message of `work` in a rolled-back transaction, or 'allowed'. */
async function attempt(client: pg.Client, work: () => Promise<unknown>): Promise<string> {
  await client.query('BEGIN');
  try {
    await work();
    // The LMS-COURSE-01 check is deferred to commit; run it now.
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    return 'allowed';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.query('ROLLBACK');
  }
}

/** A new approved version of EX101 (or of another course), so content rows may arrive with it. */
async function newVersion(client: pg.Client, courseId = EX101): Promise<void> {
  await client.query(
    `INSERT INTO curriculum.course_versions
       (id, course_id, version_no, credits_x100, credit_type, status, approved_by, approval_ref)
     VALUES ($1, $2, 99, 750, 'ects', 'approved', 'test_fixture', 'fixture')`,
    [NEW_VERSION, courseId],
  );
}

/** A new version with one unit, for asset inserts. */
async function newUnit(client: pg.Client): Promise<void> {
  await newVersion(client);
  await client.query(
    `INSERT INTO curriculum.units (id, course_version_id, week_no, position, title)
     VALUES ($1, $2, 1, 1, 'Example unit')`,
    [NEW_UNIT, NEW_VERSION],
  );
}

interface AssetInput {
  readonly id: string;
  readonly classification: string | null;
  readonly license: string | null;
  readonly language?: string;
  readonly variantOf?: string;
}

async function asset(client: pg.Client, input: AssetInput): Promise<void> {
  await client.query(
    `INSERT INTO curriculum.content_assets
       (id, course_version_id, unit_id, kind, classification, license_id, language, title,
        has_captions, has_transcript, variant_of)
     VALUES ($1, $2, $3, 'text', $4, $5, $6, 'Example asset', false, false, $7)`,
    [
      input.id,
      NEW_VERSION,
      NEW_UNIT,
      input.classification,
      input.license,
      input.language ?? 'en',
      input.variantOf ?? null,
    ],
  );
}

async function outcome(client: pg.Client, code: string, assessed: boolean): Promise<void> {
  await client.query(
    `INSERT INTO curriculum.course_outcomes
       (course_version_id, code, description, cognitive_level, assessed, position)
     VALUES ($1, $2, 'Example outcome', 'apply', $3,
             (SELECT count(*) + 1 FROM curriculum.course_outcomes WHERE course_version_id = $1))`,
    [NEW_VERSION, code, assessed],
  );
}

async function mapping(client: pg.Client, code: string, programOutcome: string): Promise<void> {
  await client.query(
    `INSERT INTO curriculum.outcome_mappings
       (course_version_id, course_outcome_code, program_version_id, program_outcome_code)
     VALUES ($1, $2, $3, $4)`,
    [NEW_VERSION, code, EX_CERT_V2, programOutcome],
  );
}

describe('course content model (M2-14, LMS-COURSE-01)', () => {
  let owner: pg.Client;

  beforeAll(async () => {
    owner = await connect(MIGRATOR_ROLE);
  });

  afterAll(async () => {
    await owner.end();
  });

  it('holds the fixture content of EX101 v2 from the reference-data apply', async () => {
    const { rows } = await owner.query<{ table: string; count: number }>(
      `SELECT 'outcomes' AS table, count(*)::int FROM curriculum.course_outcomes WHERE course_version_id = $1
       UNION ALL SELECT 'mappings', count(*)::int FROM curriculum.outcome_mappings WHERE course_version_id = $1
       UNION ALL SELECT 'units', count(*)::int FROM curriculum.units WHERE course_version_id = $1
       UNION ALL SELECT 'activities', count(*)::int FROM curriculum.activities WHERE course_version_id = $1
       UNION ALL SELECT 'assets', count(*)::int FROM curriculum.content_assets WHERE course_version_id = $1`,
      [EX101_V2],
    );
    expect(Object.fromEntries(rows.map((row) => [row.table, row.count]))).toEqual({
      outcomes: 2,
      mappings: 1,
      units: 1,
      activities: 3,
      assets: 4,
    });
  });

  it('refuses an assessed outcome that traces to no program outcome (LMS-COURSE-01)', async () => {
    const failure = await attempt(owner, async () => {
      await newVersion(owner);
      await outcome(owner, 'CLO1', true);
    });
    expect(failure).toContain('refdata.outcome_not_traced');
  });

  it('accepts an assessed outcome mapped in the same transaction, and an unassessed one unmapped', async () => {
    const result = await attempt(owner, async () => {
      await newVersion(owner);
      await outcome(owner, 'CLO1', true);
      await outcome(owner, 'CLO2', false);
      await mapping(owner, 'CLO1', 'PLO2');
    });
    expect(result).toBe('allowed');
  });

  it('does not count a mapping to a program version that does not list the course', async () => {
    const failure = await attempt(owner, async () => {
      await owner.query(
        `INSERT INTO curriculum.courses (id, code, title) VALUES ($1, 'EX199', 'Example unlisted course')`,
        [NEW_COURSE],
      );
      await newVersion(owner, NEW_COURSE);
      await outcome(owner, 'CLO1', true);
      await mapping(owner, 'CLO1', 'PLO1');
    });
    expect(failure).toContain('refdata.outcome_not_traced');
  });

  it('does not count a mapping to a retired program version', async () => {
    const failure = await attempt(owner, async () => {
      await owner.query(`UPDATE curriculum.program_versions SET status = 'retired' WHERE id = $1`, [
        EX_CERT_V2,
      ]);
      await newVersion(owner);
      await outcome(owner, 'CLO1', true);
      await mapping(owner, 'CLO1', 'PLO1');
    });
    expect(failure).toContain('refdata.outcome_not_traced');
  });

  it('refuses content added to an existing course version (B1)', async () => {
    for (const statement of [
      `INSERT INTO curriculum.units (id, course_version_id, week_no, position, title)
       VALUES ('019b2a01-0000-7000-8000-0000000007f1', '${EX101_V2}', 2, 2, 'Example late unit')`,
      `INSERT INTO curriculum.course_outcomes
         (course_version_id, code, description, cognitive_level, assessed, position)
       VALUES ('${EX101_V2}', 'CLO9', 'Example late outcome', 'apply', false, 9)`,
    ]) {
      expect(await attempt(owner, () => owner.query(statement))).toContain(
        'refdata.child_of_existing_row',
      );
    }
  });

  it('refuses an asset without a license or classification', async () => {
    for (const [license, classification] of [
      [null, 'learning'],
      [OPEN_LICENSE, null],
    ] as const) {
      const failure = await attempt(owner, async () => {
        await newUnit(owner);
        await asset(owner, { id: '019b2a01-0000-7000-8000-0000000007f3', classification, license });
      });
      expect(failure).toContain('null value');
    }
  });

  it('refuses an asset whose classification does not fit its license (LMS-COURSE-06, D17)', async () => {
    for (const [classification, license] of [
      ['learning', RESTRICTED_LICENSE],
      ['restricted', OPEN_LICENSE],
    ] as const) {
      const failure = await attempt(owner, async () => {
        await newUnit(owner);
        await asset(owner, { id: '019b2a01-0000-7000-8000-0000000007f3', classification, license });
      });
      expect(failure).toContain('refdata.asset_license_mismatch');
    }
  });

  it('refuses a variant with another classification, the same language, or of a variant', async () => {
    const original = '019b2a01-0000-7000-8000-0000000007f3';
    const variant = '019b2a01-0000-7000-8000-0000000007f4';
    const cases: readonly [AssetInput, string][] = [
      [
        {
          id: variant,
          classification: 'learning',
          license: OPEN_LICENSE,
          language: 'ar',
          variantOf: original,
        },
        'content_assets_variant_fk',
      ],
      [
        { id: variant, classification: 'assessment', license: OPEN_LICENSE, variantOf: original },
        'refdata.asset_variant_invalid',
      ],
    ];
    for (const [input, expected] of cases) {
      const failure = await attempt(owner, async () => {
        await newUnit(owner);
        await asset(owner, { id: original, classification: 'assessment', license: OPEN_LICENSE });
        await asset(owner, input);
      });
      expect(failure).toContain(expected);
    }
    const otherUnit = await attempt(owner, async () => {
      await newUnit(owner);
      await asset(owner, { id: original, classification: 'learning', license: OPEN_LICENSE });
      await owner.query(
        `INSERT INTO curriculum.units (id, course_version_id, week_no, position, title)
         VALUES ('019b2a01-0000-7000-8000-0000000007f6', $1, 2, 2, 'Example unit two')`,
        [NEW_VERSION],
      );
      await owner.query(
        `INSERT INTO curriculum.content_assets
           (id, course_version_id, unit_id, kind, classification, license_id, language, title,
            has_captions, has_transcript, variant_of)
         VALUES ($1, $2, '019b2a01-0000-7000-8000-0000000007f6', 'text', 'learning', $3, 'ar',
                 'Example variant', false, false, $4)`,
        [variant, NEW_VERSION, OPEN_LICENSE, original],
      );
    });
    expect(otherUnit).toContain('content_assets_variant_fk');
    const nested = await attempt(owner, async () => {
      await newUnit(owner);
      await asset(owner, { id: original, classification: 'learning', license: OPEN_LICENSE });
      await asset(owner, {
        id: variant,
        classification: 'learning',
        license: OPEN_LICENSE,
        language: 'ar',
        variantOf: original,
      });
      await asset(owner, {
        id: '019b2a01-0000-7000-8000-0000000007f5',
        classification: 'learning',
        license: OPEN_LICENSE,
        language: 'ur',
        variantOf: variant,
      });
    });
    expect(nested).toContain('refdata.asset_variant_invalid');
  });

  it('changes only the expiry of a license, and no content row', async () => {
    expect(
      await attempt(owner, () =>
        owner.query(`UPDATE curriculum.licenses SET expires_on = '2030-01-01' WHERE id = $1`, [
          OPEN_LICENSE,
        ]),
      ),
    ).toBe('allowed');
    expect(
      await attempt(owner, () =>
        owner.query(`UPDATE curriculum.licenses SET holder = 'Example Other' WHERE id = $1`, [
          OPEN_LICENSE,
        ]),
      ),
    ).toContain('refdata.');
    expect(
      await attempt(owner, () =>
        owner.query(`DELETE FROM curriculum.content_assets WHERE course_version_id = $1`, [
          EX101_V2,
        ]),
      ),
    ).toContain('refdata.row_never_deleted');
  });
});
