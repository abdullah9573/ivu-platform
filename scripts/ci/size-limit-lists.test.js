// Tests for the TODO(SIZE-1) lists in eslint.config.js. Run with: node --test scripts/ci/
// Owner decision 2026-12-24 (AGENTS.md section 6): files over the size
// limits when the rule came in are listed so lint passes; the lists may
// only shrink, and every entry must still name a file. Lower a ceiling
// below when a split removes files from its list.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import config from '../../eslint.config.js';

const ROOT = join(import.meta.dirname, '..', '..');

/** The most entries each list may hold: lower it whenever a split shortens a list. */
const CEILINGS = { 'max-lines': 51, 'max-lines-per-function': 126 };

/** The files of every config block that switches `rule` off. */
function exemptFiles(rule) {
  return config
    .filter((block) => block.rules?.[rule] === 'off')
    .flatMap((block) => block.files ?? []);
}

describe('size limit exemption lists (TODO(SIZE-1))', () => {
  for (const [rule, ceiling] of Object.entries(CEILINGS)) {
    it(`${rule}: never grows past ${ceiling} files`, () => {
      const files = exemptFiles(rule);
      assert.ok(files.length > 0, `no block switches ${rule} off`);
      assert.ok(
        files.length <= ceiling,
        `${files.length} files are exempt from ${rule}; split new code instead of adding it`,
      );
    });

    it(`${rule}: lists plain paths that exist, once each`, () => {
      const files = exemptFiles(rule);
      assert.equal(new Set(files).size, files.length, 'a file is listed twice');
      for (const file of files) {
        assert.doesNotMatch(file, /[*?{}[\]]/, `${file}: list files, not patterns`);
        assert.ok(
          existsSync(join(ROOT, file)),
          `${file} no longer exists; remove it from the list`,
        );
      }
    });
  }
});
