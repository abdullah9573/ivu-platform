import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noticeTextProblems } from './notice-texts-check.js';
import { canonicalJson, sha256Hex } from './refdata-hash.js';
import { mergeSets, parseSet, type ApprovalStatus, type RawRefdataFiles } from './refdata-parse.js';
import { checkReferences } from './refdata-references.js';
import { REFDATA_FILES, type RefdataFileName, type RefdataSet } from './refdata-schemas.js';

// Loading and checking the reviewed reference-data files (Milestone 1 task
// 1; database design D2, D23; owner decisions 2026-12-19 on Q-13 and on
// sensitive reference data). A file set is accepted only when:
//
// 1. every file matches its Zod schema (refdata-schemas.ts);
// 2. every sensitive file's last approver record covers exactly its current
//    data (SHA-256 of the canonical JSON without `approvals`): a change to a
//    permission, grantability, removability or conflict row, a curriculum
//    row or a country policy or authorization, made without adding an
//    approver record, fails here, in the unit tests and in the sync tool;
// 3. every cross reference resolves (role codes, permission codes, course
//    and program versions, countries, credit types, purposes, territories)
//    and every versioned row names an approval of its own file;
// 4. every program authorization and every approved country policy has its
//    five distinct signatories, one per role of the authorization matrix,
//    and an approved country a cleared legal review of every REG-01 area
//    (SRS §30, milestone Decisions 20; Milestone 1 task 16); fixture
//    signatories, and only they, carry the fixture prefix;
// 5. every published privacy notice's text file `files/<fileId>.txt` exists,
//    has 1 to NOTICE_TEXT_MAX characters and matches the version's
//    `textSha256` (notice-texts-check.ts).
//
// The approver record does not prove that the owner approved: the owner's
// approval on the pull request does, and merging needs it. The record makes
// every change visible, names its approver and pins what was approved.

// This file is the entry point: hashing (refdata-hash.ts), parsing and the
// approver records (refdata-parse.ts) and the cross references
// (refdata-references.ts) live next to it.

export { approvedDataHash, canonicalJson, sha256Hex } from './refdata-hash.js';
export type { ApprovalStatus, RawRefdataFiles } from './refdata-parse.js';

/** apps/api/refdata, from src/platform/refdata (tests) and dist/platform/refdata (the CLI). */
export const REFDATA_DIR = fileURLToPath(new URL('../../../refdata', import.meta.url));

/**
 * Fake test rows (the test country XA, example curriculum, tax codes and
 * territories): applied only to development and test databases, never in
 * production (fix round 1, D2).
 */
export const REFDATA_FIXTURES_DIR = fileURLToPath(
  new URL('../../../refdata/fixtures', import.meta.url),
);

/** A file set that breaks a rule; the message lists every problem found. */
export class RefdataFileError extends Error {
  override readonly name = 'RefdataFileError';

  constructor(readonly problems: readonly string[]) {
    super(`reference data is invalid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
}

/** Reads every file of the directory as JSON (no validation yet). */
export async function readRefdataFiles(dir: string = REFDATA_DIR): Promise<RawRefdataFiles> {
  const entries = await Promise.all(
    (Object.keys(REFDATA_FILES) as RefdataFileName[]).map(async (name) => {
      const text = await readFile(join(dir, name), 'utf8');
      try {
        return [name, JSON.parse(text) as unknown] as const;
      } catch {
        throw new RefdataFileError([`${name}: not valid JSON`]);
      }
    }),
  );
  return Object.fromEntries(entries) as Record<RefdataFileName, unknown>;
}

/** A validated file set and its checksum. */
export interface LoadedRefdata {
  readonly set: RefdataSet;
  /** SHA-256 of the canonical JSON of every file: the run record's checksum. */
  readonly checksum: string;
  readonly approvals: readonly ApprovalStatus[];
  /** True when the fake test rows of fixtures/ are included. */
  readonly includesFixtures: boolean;
}

/**
 * Validates a raw file set: schemas, approver records and cross references.
 * With `fixtures`, the fake test rows (apps/api/refdata/fixtures/) are added
 * to the production rows; only development and test databases get them
 * (loadRefdata checks the environment). Throws RefdataFileError with every
 * problem found.
 */
export function validateRefdata(raw: RawRefdataFiles, fixtures?: RawRefdataFiles): LoadedRefdata {
  const problems: string[] = [];
  const production = parseSet(raw, 'owner', '', problems);
  const extra =
    fixtures === undefined ? undefined : parseSet(fixtures, 'test_fixture', 'fixtures/', problems);
  if (production === undefined || (fixtures !== undefined && extra === undefined)) {
    throw new RefdataFileError(problems);
  }
  const set: RefdataSet =
    extra === undefined ? production.set : mergeSets(production.set, extra.set);

  checkReferences(set, problems);
  if (problems.length > 0) throw new RefdataFileError(problems);
  const files = (source: RawRefdataFiles) =>
    Object.fromEntries(
      (Object.keys(REFDATA_FILES) as RefdataFileName[]).map((name) => [name, source[name]]),
    );
  return {
    set,
    checksum: sha256Hex(
      canonicalJson(
        fixtures === undefined ? files(raw) : { production: files(raw), fixtures: files(fixtures) },
      ),
    ),
    approvals: [...production.approvals, ...(extra?.approvals ?? [])],
    includesFixtures: fixtures !== undefined,
  };
}

/** The fixture files were asked for outside development or test. */
export class RefdataFixturesRefusedError extends Error {
  override readonly name = 'RefdataFixturesRefusedError';

  constructor(nodeEnv: string) {
    super(
      `the fake test rows in apps/api/refdata/fixtures/ are applied only in development or test, not in ${nodeEnv} (D2 fix round)`,
    );
  }
}

/** True only in development and test, the environments that hold the fake test rows (D2). */
export const fixturesAllowed = (nodeEnv: string): boolean =>
  nodeEnv === 'development' || nodeEnv === 'test';

/** Refuses the fixture rows unless the validated config says development or test. */
export function assertFixturesAllowed(nodeEnv: string): void {
  if (!fixturesAllowed(nodeEnv)) {
    throw new RefdataFixturesRefusedError(nodeEnv);
  }
}

/** Options of loadRefdata. */
export interface LoadRefdataOptions {
  readonly dir?: string;
  /** Add the fake test rows; refused unless `nodeEnv` is development or test. */
  readonly fixtures?: { readonly nodeEnv: string; readonly dir?: string };
}

/** Reads and validates the files (the committed production set by default). */
export async function loadRefdata(options: LoadRefdataOptions = {}): Promise<LoadedRefdata> {
  if (options.fixtures !== undefined) assertFixturesAllowed(options.fixtures.nodeEnv);
  const dir = options.dir ?? REFDATA_DIR;
  const raw = await readRefdataFiles(dir);
  const fixturesDir = options.fixtures?.dir ?? REFDATA_FIXTURES_DIR;
  const fixtures = options.fixtures === undefined ? undefined : await readRefdataFiles(fixturesDir);
  const loaded = validateRefdata(raw, fixtures);
  const problems = [
    ...(await noticeTextProblems(raw, dir, '')),
    ...(fixtures === undefined ? [] : await noticeTextProblems(fixtures, fixturesDir, 'fixtures/')),
  ];
  if (problems.length > 0) throw new RefdataFileError(problems);
  return loaded;
}
