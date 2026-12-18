// Tests for the commit-msg and pr-title modes of .githooks/guardrails.py
// (AGENTS.md section 6, docs/commit-messages.md). Run with: node --test scripts/ci/
// The hook is Python (standard library only), so each case runs it as a
// child process on a temporary file, the way git and the CI job call it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARDRAILS = fileURLToPath(new URL('../../.githooks/guardrails.py', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ivu-guardrails-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// Arabic letter alef, built from its code point so this file stays English.
const NON_ENGLISH = String.fromCodePoint(0x0627);
const SCISSORS = '# ------------------------ >8 ------------------------';

let count = 0;
/** Runs the hook in `mode` on `text`; returns its exit code and error text. */
function runHook(mode, text) {
  count += 1;
  const file = join(dir, `MESSAGE_${count}`);
  writeFileSync(file, text);
  const result = spawnSync('python3', [GUARDRAILS, mode, file], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}

function accepts(message, mode = 'commit-msg') {
  const { status, stderr } = runHook(mode, message);
  assert.equal(status, 0, stderr);
}

function rejects(message, reason, mode = 'commit-msg') {
  const { status, stderr } = runHook(mode, message);
  assert.equal(status, 1, `expected a rejection for ${JSON.stringify(message)}`);
  assert.match(stderr, reason);
}

describe('commit subject', () => {
  it('accepts a conventional subject', () => accepts('feat(identity): add sign-in\n'));

  it('accepts a subject that ends with a task id', () =>
    accepts('feat(db): add the migration runner (M0-7)\n'));

  it('accepts a breaking subject with its footer', () =>
    accepts(
      'feat(api)!: rename the tenant header\n\nWhy.\n\nBREAKING CHANGE: clients must send x-tenant.\n',
    ));

  it('accepts a subject of exactly 72 characters', () => {
    const subject = 'docs(repo): ' + 'a'.repeat(60);
    assert.equal(subject.length, 72);
    accepts(`${subject}\n`);
  });

  it('rejects a subject over 72 characters', () =>
    rejects(`docs(repo): ${'a'.repeat(61)}\n`, /73 characters; keep it to 72/));

  it('rejects a free-form subject', () => rejects('first commit\n', /<type>\(<module>\)/));

  it('rejects an unknown type', () => rejects('feature(repo): add stuff\n', /<type>\(<module>\)/));

  it('rejects a description that starts with a capital letter', () =>
    rejects('feat(repo): Add stuff\n', /lowercase letter/));

  it('rejects a description that does not start with a letter', () =>
    rejects('feat(repo): 2 more checks\n', /lowercase letter/));

  for (const opener of ['added', 'adds', 'fixed', 'fixes', 'updated', 'updates']) {
    it(`rejects the non-imperative opener "${opener}"`, () =>
      rejects(`feat(repo): ${opener} stuff\n`, /imperative mood/));
  }

  it('does not mistake an imperative word for a denied opener', () =>
    accepts('fix(repo): address the addresses check\n'));

  it('rejects "Added stuff" (capital and past tense)', () =>
    rejects('feat(repo): Added stuff\n', /lowercase letter/));

  for (const subject of [
    "Merge branch 'main' into feat/db/x",
    'Revert "feat(db): add the migration runner"',
    'fixup! feat(db): add the migration runner',
    'squash! feat(db): add the migration runner',
    'amend! feat(db): add the migration runner',
  ]) {
    it(`allows the git-made subject "${subject.slice(0, 20)}..."`, () => accepts(`${subject}\n`));
  }

  it('treats a leading "#" line as the subject (git keeps it under -m and -F)', () =>
    rejects('# a note\nfeat(repo): add stuff\n', /<type>\(<module>\)/));

  it('rejects a subject with leading spaces', () =>
    rejects('  feat(repo): add stuff\n', /<type>\(<module>\)/));
});

describe('breaking changes', () => {
  it('rejects a "!" subject without a BREAKING CHANGE footer', () =>
    rejects('feat(api)!: rename the tenant header\n\nWhy.\n', /BREAKING CHANGE:/));

  it('accepts the BREAKING-CHANGE spelling of the footer', () =>
    accepts('feat(api)!: rename the header\n\nBREAKING-CHANGE: clients must send x-tenant.\n'));

  it('does not count a footer that is not at the start of a line', () =>
    rejects(
      'feat(api)!: rename the header\n\n# BREAKING CHANGE: not a footer\n',
      /BREAKING CHANGE:/,
    ));

  it('accepts a BREAKING CHANGE footer without "!" (the hook checks one direction)', () =>
    accepts('feat(api): rename the header\n\nBREAKING CHANGE: clients must send x-tenant.\n'));
});

describe('full message (as written with -m and -F)', () => {
  it('checks a "#" line in the body for English', () =>
    rejects(`feat(repo): add stuff\n\n# ${NON_ENGLISH}\n`, /must be in English/));

  it('checks text below a hand-written scissors line', () =>
    rejects(`feat(repo): add stuff\n\n${SCISSORS}\n${NON_ENGLISH}\n`, /must be in English/));

  it('checks the last line of a long body with trailers', () =>
    rejects(
      `feat(db): add the runner\n\nWhy.\n\nRefs: M0-7\nCo-Authored-By: ${NON_ENGLISH}\n`,
      /must be in English/,
    ));

  it('accepts a full message with a body and trailers', () =>
    accepts(
      'feat(db): add the runner (M0-7)\n\nThe old one could not retry.\n\n' +
        'Refs: M0-7\nCo-Authored-By: Example Bot <bot@example.com>\n',
    ));
});

describe('pull request title (squash merge adds " (#NN)")', () => {
  it('accepts a title of exactly 66 characters', () => {
    const title = 'docs(repo): ' + 'a'.repeat(54);
    assert.equal(title.length, 66);
    accepts(title, 'pr-title');
  });

  it('rejects a title over 66 characters', () =>
    rejects(`docs(repo): ${'a'.repeat(55)}`, /67 characters; keep it to 66/, 'pr-title'));

  it('applies the subject rules to the title', () =>
    rejects('feat(repo): Added stuff', /lowercase letter/, 'pr-title'));

  it('accepts a "!" title without a footer (the merge body carries it)', () =>
    accepts('feat(api)!: rename the tenant header', 'pr-title'));

  it('rejects a title that is not one line', () =>
    rejects('feat(repo): add stuff\nsecond line', /one line/, 'pr-title'));

  it('rejects a non-English title', () =>
    rejects(`feat(repo): add ${NON_ENGLISH}`, /must be in English/, 'pr-title'));

  it('rejects a title that only looks git-made: "Merge the new login page"', () =>
    rejects('Merge the new login page', /<type>\(<module>\)/, 'pr-title'));

  for (const title of [
    'fixup! feat(db): add x',
    'squash! feat(db): add x',
    'amend! feat(db): add x',
  ]) {
    it(`rejects the git-made title "${title}"`, () =>
      rejects(title, /<type>\(<module>\)/, 'pr-title'));
  }

  it('accepts a revert title as GitHub writes it', () =>
    accepts('Revert "feat(db): add the migration runner"', 'pr-title'));
});
