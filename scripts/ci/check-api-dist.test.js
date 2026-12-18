// Tests for check-api-dist.js. Run with: node --test scripts/ci/
// Review of PR #17 (M0-8): test helpers can mint all-tenant scope, so no
// file from a testing/ folder (and no spec) may reach the built API.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { findForbiddenDistFiles } from './check-api-dist.js';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'ivu-dist-'));
  for (const file of files) {
    const path = join(root, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
  }
  return root;
}

describe('findForbiddenDistFiles', () => {
  it('accepts a build without test code', () => {
    const root = fixture(['main.js', 'platform/db/clients.js', 'platform/db/clients.d.ts']);
    try {
      assert.deepEqual(findForbiddenDistFiles(root), []);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('refuses any file under a testing folder, at any depth', () => {
    const root = fixture([
      'main.js',
      'platform/db/testing/tenancy-fixtures.js',
      'platform/auth/testing/token-factory.js.map',
      'testing/top.js',
    ]);
    try {
      assert.deepEqual(findForbiddenDistFiles(root), [
        'platform/auth/testing/token-factory.js.map',
        'platform/db/testing/tenancy-fixtures.js',
        'testing/top.js',
      ]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('refuses compiled spec files', () => {
    const root = fixture(['platform/db/clients.spec.js', 'platform/db/x.int.spec.d.ts']);
    try {
      assert.deepEqual(findForbiddenDistFiles(root), [
        'platform/db/clients.spec.js',
        'platform/db/x.int.spec.d.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('does not mistake a name that only contains "testing" for the folder', () => {
    const root = fixture(['platform/load-testing-notes.js', 'platform/testingx/a.js']);
    try {
      assert.deepEqual(findForbiddenDistFiles(root), []);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('fails closed when the build folder is missing', () => {
    assert.throws(() => findForbiddenDistFiles(join(tmpdir(), 'ivu-no-such-dist')), /not found/);
  });
});
