import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { noticeTextProblems } from './notice-texts-check.js';
import { sha256Hex } from './refdata-hash.js';
import type { RawRefdataFiles } from './refdata-parse.js';

const FILE = '019b2a03-0000-7000-8000-000000000903';
const TEXT = 'Example notice text, fake.';

const rawWith = (textSha256: string | null, status = 'published') =>
  ({
    'privacy.json': {
      notices: [
        { code: 'example_notice', versions: [{ versionNo: 1, fileId: FILE, textSha256, status }] },
      ],
    },
  }) as unknown as RawRefdataFiles;

async function dirWith(text?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'notice-check-'));
  await mkdir(join(dir, 'files'));
  if (text !== undefined) await writeFile(join(dir, 'files', `${FILE}.txt`), text);
  return dir;
}

describe('published notice texts are pinned by the reviewed JSON (D1)', () => {
  it('accepts a text that matches its textSha256', async () => {
    expect(await noticeTextProblems(rawWith(sha256Hex(TEXT)), await dirWith(TEXT), '')).toEqual([]);
  });

  it('refuses a missing text file', async () => {
    const problems = await noticeTextProblems(rawWith(sha256Hex(TEXT)), await dirWith(), '');
    expect(problems).toEqual([expect.stringMatching(/is missing/)]);
  });

  it('refuses a text changed after review', async () => {
    const problems = await noticeTextProblems(
      rawWith(sha256Hex(TEXT)),
      await dirWith(`${TEXT} Changed.`),
      'fixtures/',
    );
    expect(problems).toEqual([expect.stringMatching(/^fixtures\/privacy.json: .*does not match/)]);
  });

  it('checks nothing for a retired version', async () => {
    expect(
      await noticeTextProblems(rawWith(sha256Hex(TEXT), 'retired'), await dirWith(), ''),
    ).toEqual([]);
  });
});
