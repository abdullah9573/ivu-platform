import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkNoMocks, MARKERS } from './no-mocks.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const recognition = MARKERS.find((m) => m.source === 'src/mocks/catalog-data.ts');

/** Writes a file under the fake app root, making its folders first. */
function write(root, relative, text) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}

/** Runs the build gate the way `pnpm build` does, from a copy of the scripts under `root`. */
function runGate(root, via = root) {
  for (const name of ['check-no-mocks.mjs', 'no-mocks.mjs']) {
    write(root, `scripts/${name}`, '');
    copyFileSync(path.join(import.meta.dirname, name), path.join(root, 'scripts', name));
  }
  return spawnSync(process.execPath, [path.join(via, 'scripts', 'check-no-mocks.mjs')], {
    encoding: 'utf8',
  });
}

describe('check-no-mocks build gate', () => {
  let root;

  beforeEach(() => {
    // A fake app: the real marker sources and a small build output.
    root = mkdtempSync(path.join(tmpdir(), 'check-no-mocks-'));
    for (const marker of MARKERS) {
      write(root, marker.source, readFileSync(path.join(appRoot, marker.source), 'utf8'));
    }
    write(root, '.next/server/app/programmes.html', '<h1>Programmes</h1>');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps every marker in its source file', () => {
    expect(recognition).toBeDefined();
    for (const marker of MARKERS) {
      expect(readFileSync(path.join(appRoot, marker.source), 'utf8')).toContain(marker.text);
    }
  });

  it('passes a clean build', () => {
    expect(checkNoMocks(root)).toEqual([]);
  });

  it('fails when the preview recognition text leaks into the build (HEF-03)', () => {
    write(
      root,
      '.next/static/chunks/page.js',
      `const r = "Imperial Virtual University (${recognition.text})";`,
    );
    const problems = checkNoMocks(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(recognition.text);
  });

  it('fails on every other marker as before', () => {
    for (const marker of MARKERS) {
      write(root, '.next/server/app/leak.rsc', marker.text);
      expect(checkNoMocks(root).join('\n')).toContain(marker.text);
    }
  });

  it('ignores the development server output', () => {
    write(root, '.next/dev/static/chunks/page.js', recognition.text);
    expect(checkNoMocks(root)).toEqual([]);
  });

  it('fails when a marker is no longer in its source', () => {
    write(root, recognition.source, 'export {};');
    expect(checkNoMocks(root)[0]).toContain('no longer in src/mocks/catalog-data.ts');
  });

  it('exits non-zero from the command line when the recognition text leaks (HEF-03)', () => {
    write(root, '.next/server/app/programmes.rsc', recognition.text);
    const run = runGate(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(recognition.text);
  });

  it('exits zero from the command line on a clean build', () => {
    expect(runGate(root).status).toBe(0);
  });

  it('still runs the gate when started through a symlinked folder', () => {
    write(root, '.next/server/app/programmes.rsc', recognition.text);
    const link = `${root}-link`;
    symlinkSync(root, link, 'dir');
    try {
      expect(runGate(root, link).status).toBe(1);
    } finally {
      rmSync(link, { force: true });
    }
  });
});
