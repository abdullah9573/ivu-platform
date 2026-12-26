import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REFDATA_DIR, REFDATA_FIXTURES_DIR } from './refdata-files.js';

// The text of a published privacy notice version (data model 2.3: "the
// notice text as a file"; fix round 1, D1: a published version always has
// its text). The text lives next to the reviewed reference data, as
// `files/<fileId>.txt`: the production set in apps/api/refdata/files, and
// the placeholder texts of the fixture set in refdata/fixtures/files (owner
// decision 2026-12-20, d), which only development and test read, as only
// they apply the fixture rows.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The most bytes of notice text read; a larger file is refused, never cut. */
export const NOTICE_TEXT_MAX_BYTES = 256 * 1024;

/** Where notice texts are read from. */
export interface NoticeTextOptions {
  /** True only in development and test: the fixture placeholder texts are read too. */
  readonly fixtures: boolean;
  /** Test seams: the production and fixture directories. */
  readonly dir?: string;
  readonly fixturesDir?: string;
}

/**
 * The text of the notice file `fileId`, or undefined when no such file
 * exists. The id is checked before it becomes a path, so no other file can
 * be named.
 */
export async function readNoticeText(
  fileId: string,
  options: NoticeTextOptions,
): Promise<string | undefined> {
  if (!UUID.test(fileId)) return undefined;
  const dirs = [options.dir ?? REFDATA_DIR];
  if (options.fixtures) dirs.push(options.fixturesDir ?? REFDATA_FIXTURES_DIR);
  for (const dir of dirs) {
    const text = await readIfPresent(join(dir, 'files', `${fileId}.txt`));
    if (text !== undefined) return text;
  }
  return undefined;
}

async function readIfPresent(path: string): Promise<string | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (bytes.length > NOTICE_TEXT_MAX_BYTES) throw new Error('notice text file is too large');
  return bytes.toString('utf8');
}
