import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOTICE_TEXT_MAX_BYTES, readNoticeText } from './notice-text.js';

const ID = '019b2a03-0000-7000-8000-000000000103';

async function dirs() {
  const root = await mkdtemp(join(tmpdir(), 'notice-text-'));
  const dir = join(root, 'prod');
  const fixturesDir = join(root, 'fixtures');
  await mkdir(join(dir, 'files'), { recursive: true });
  await mkdir(join(fixturesDir, 'files'), { recursive: true });
  return { dir, fixturesDir };
}

describe('notice text (data model 2.3, D1)', () => {
  it('reads the production text first, and fixture texts only when allowed', async () => {
    const d = await dirs();
    await writeFile(join(d.fixturesDir, 'files', `${ID}.txt`), 'Example placeholder text');
    expect(await readNoticeText(ID, { ...d, fixtures: false })).toBeUndefined();
    expect(await readNoticeText(ID, { ...d, fixtures: true })).toBe('Example placeholder text');
    await writeFile(join(d.dir, 'files', `${ID}.txt`), 'Example production text');
    expect(await readNoticeText(ID, { ...d, fixtures: true })).toBe('Example production text');
  });

  it('never turns an id that is not a uuid into a path', async () => {
    const d = await dirs();
    expect(await readNoticeText('../../package', { ...d, fixtures: true })).toBeUndefined();
    expect(await readNoticeText(`${ID}/x`, { ...d, fixtures: true })).toBeUndefined();
  });

  it('refuses a file larger than the limit instead of cutting it', async () => {
    const d = await dirs();
    await writeFile(join(d.dir, 'files', `${ID}.txt`), 'x'.repeat(NOTICE_TEXT_MAX_BYTES + 1));
    await expect(readNoticeText(ID, { ...d, fixtures: false })).rejects.toThrow(/too large/);
  });

  it('serves the committed fixture placeholder of the applicant notice', async () => {
    const text = await readNoticeText(ID, { fixtures: true });
    expect(text).toMatch(/PLACEHOLDER, NOT LEGAL TEXT/);
  });
});
