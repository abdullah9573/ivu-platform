// Fails CI when the pnpm supply-chain protection is weakened (SEC-13;
// architecture section 12, change 1; decision log 2026-12-16 and 2026-12-17).
//
// pnpm-workspace.yaml may contain ONLY the settings in ALLOWED_KEYS (an
// allowlist: any other key, including ones pnpm adds later, is refused). It
// must set minimumReleaseAge (at least 1440 minutes), minimumReleaseAgeStrict,
// blockExoticSubdeps, strictDepBuilds and engineStrict to true, and
// trustPolicy to no-downgrade. Overrides may only pin registry versions.
// The root package.json must not have a "pnpm", "resolutions" or "overrides" field, and files that can
// change installs or switch off a scanner (.pnpmfile.*, .npmrc,
// .gitleaks.toml, .gitleaksignore, .semgrepignore) must not exist.
//
// Usage: node scripts/ci/verify-supply-chain.js [path/to/pnpm-workspace.yaml]
//
// The file is read line by line instead of with a YAML library, so this check
// needs no dependency and runs before `pnpm install`. To make that safe it
// FAILS CLOSED: only plain `key: value` lines, `key:` blocks with simple
// indented children, comments and blank lines are accepted. Any other YAML
// form (quoted or explicit keys, merge keys, anchors, aliases, tags, flow or
// block scalars, quotes not closed on the same line, extra line-break
// characters) is refused, because pnpm's YAML
// parser could read it differently from this script.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_RELEASE_AGE_MINUTES = 1440;
const REQUIRED_TRUE = [
  'minimumReleaseAgeStrict',
  'blockExoticSubdeps',
  'strictDepBuilds',
  'engineStrict',
];
// Every setting this script understands. Adding one needs a recorded decision.
const ALLOWED_KEYS = new Set([
  'packages',
  'minimumReleaseAge',
  'minimumReleaseAgeStrict',
  'blockExoticSubdeps',
  'strictDepBuilds',
  'engineStrict',
  'trustPolicy',
  'savePrefix',
  'allowBuilds',
  'overrides',
]);
const BLOCK_KEYS = new Set(['packages', 'allowBuilds', 'overrides']);
const FORBIDDEN_FILES = [
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.npmrc',
  '.gitleaks.toml',
  '.gitleaksignore',
  '.semgrepignore',
];

// Only YAML whitespace (space, tab) is accepted, never other Unicode spaces.
const TOP_LEVEL = /^([A-Za-z][A-Za-z0-9]*):(?:[ \t]+(.*))?$/;
const CHILD_ENTRY = /^( +)(['"]?)([^'":\s]+)\2[ \t]*:[ \t]*(.*)$/;
const CHILD_LIST_ITEM = /^( +)-[ \t]+(.+)$/;
// A registry version range ("1.2.3", "^1.2", ">=1.0.0 <2", "1 || 2", "*").
const VERSION_RANGE =
  /^(?:\*|(?:[<>=~^]*v?\d[\w.+-]*)(?:[ \t]+(?:\|\|[ \t]+)?[<>=~^]*v?\d[\w.+-]*)*)$/;
// Line breaks YAML recognises besides "\n", plus a byte-order mark.
const EXTRA_LINE_BREAKS = /\r(?!\n)|[\u0085\u2028\u2029\uFEFF]/;

function stripComment(value) {
  const hash = value.search(/(^|[ \t])#/);
  return (hash === -1 ? value : value.slice(0, hash)).trim();
}

function unquote(value) {
  const match = /^(['"])(.*)\1$/.exec(value);
  return match ? match[2] : value;
}

function withoutQuotedText(value) {
  return value.replace(/'[^']*'|"[^"]*"/g, '');
}

/** Returns a list of problems in pnpm-workspace.yaml; an empty list means it is acceptable. */
export function findSupplyChainProblems(text) {
  const problems = [];
  if (EXTRA_LINE_BREAKS.test(text)) {
    problems.push(
      'the file contains a carriage return that is not part of a Windows line ending (CRLF), or another line-break or byte-order-mark character',
    );
  }

  const settings = new Map();
  let currentKey = null;
  let currentHasInlineValue = false;
  let childIndent = null;

  text.split(/\r\n|\n/).forEach((line, index) => {
    if (line.trim() === '' || /^[ \t]*#/.test(line)) return;

    // A quote that is not closed on the same line starts a multi-line scalar,
    // whose next lines (even ones that look like comments) pnpm reads as part
    // of the value. Complete quoted strings are removed first, then a trailing
    // comment, so an apostrophe inside a comment is fine.
    if (/['"]/.test(stripComment(withoutQuotedText(line)))) {
      problems.push(`line ${index + 1} has a quote that is not closed on the same line`);
      currentKey = null;
      return;
    }

    if (/^[ \t]/.test(line)) {
      if (/^ *\t/.test(line)) {
        problems.push(`line ${index + 1} is indented with a tab; use spaces`);
        return;
      }
      if (currentKey === null) {
        problems.push(`line ${index + 1} is indented but belongs to no setting`);
        return;
      }
      if (currentHasInlineValue) {
        problems.push(
          `${currentKey} has a value that continues on the next line; write it on one line`,
        );
        return;
      }
      if (/[&*!]/.test(withoutQuotedText(stripComment(line)))) {
        problems.push(`line ${index + 1} uses a YAML anchor, alias or tag (&, *, !)`);
        return;
      }
      const entry = CHILD_ENTRY.exec(line) ?? CHILD_LIST_ITEM.exec(line);
      const indent = entry ? entry[1].length : -1;
      if (!entry || (childIndent !== null && indent !== childIndent)) {
        problems.push(
          `line ${index + 1} is not a simple entry of ${currentKey} (one level of "key: value" or "- item")`,
        );
        return;
      }
      childIndent = indent;
      if (currentKey === 'overrides') {
        const name = entry[3] ?? '';
        const value = unquote(stripComment(entry[4] ?? ''));
        if (!CHILD_ENTRY.test(line) || !VERSION_RANGE.test(value)) {
          problems.push(
            `overrides entry "${name}" must be a registry version range, not a URL, path or other protocol`,
          );
        }
      }
      return;
    }

    const match = TOP_LEVEL.exec(line);
    if (!match) {
      problems.push(
        `line ${index + 1} is not a plain "key: value" setting (quoted keys, ?, <<, &, *, --- and lists are not allowed at the top level)`,
      );
      currentKey = null;
      return;
    }

    const key = match[1];
    const value = unquote(stripComment(match[2] ?? ''));
    if (!ALLOWED_KEYS.has(key)) {
      problems.push(
        `${key} is not an allowed setting (only the settings this check understands are allowed; adding one needs a recorded decision and a change to this script)`,
      );
    }
    if (/^[{[&*!|>]/.test(value)) {
      problems.push(
        `${key} uses a YAML form this check does not read (flow, anchor, alias, tag or block scalar)`,
      );
    }
    if (BLOCK_KEYS.has(key) && value !== '') {
      problems.push(`${key} must be written as a block of indented entries`);
    }
    if (settings.has(key)) problems.push(`${key} is set more than once`);
    settings.set(key, value);
    currentKey = key;
    currentHasInlineValue = value !== '';
    childIndent = null;
  });

  const age = settings.get('minimumReleaseAge');
  if (age === undefined || !/^\d+$/.test(age) || Number(age) < MIN_RELEASE_AGE_MINUTES) {
    problems.push(
      `minimumReleaseAge must be a whole number of minutes, at least ${MIN_RELEASE_AGE_MINUTES}`,
    );
  }

  for (const key of REQUIRED_TRUE) {
    if (settings.get(key)?.toLowerCase() !== 'true') {
      problems.push(`${key} must be set to true`);
    }
  }

  if (settings.get('trustPolicy') !== 'no-downgrade') {
    problems.push('trustPolicy must be set to no-downgrade');
  }

  return problems;
}

/** Returns problems in the root package.json (parsed). */
export function findPackageJsonProblems(packageJson) {
  const problems = [];
  if (Object.hasOwn(packageJson, 'pnpm')) {
    problems.push(
      'package.json must not have a "pnpm" field; pnpm settings belong in pnpm-workspace.yaml, where CI checks them',
    );
  }
  // pnpm also reads `resolutions` (and npm-style `overrides`) as dependency overrides.
  for (const field of ['resolutions', 'overrides']) {
    if (Object.hasOwn(packageJson, field)) {
      problems.push(
        `package.json must not have a "${field}" field; dependency overrides belong in pnpm-workspace.yaml, where CI checks them`,
      );
    }
  }
  return problems;
}

/** Returns a problem for each forbidden file that exists. `exists(name)` checks the repository root. */
export function findForbiddenFiles(exists) {
  return FORBIDDEN_FILES.filter((name) => exists(name)).map(
    (name) =>
      `${name} is not allowed in the repository root (it can change installs or switch off a scanner; adding it needs a recorded decision and a change to this script)`,
  );
}

function main() {
  const path = resolve(process.argv[2] ?? 'pnpm-workspace.yaml');
  const root = dirname(path);
  const packageJsonPath = join(root, 'package.json');
  const problems = [
    ...findSupplyChainProblems(readFileSync(path, 'utf8')),
    ...(existsSync(packageJsonPath)
      ? findPackageJsonProblems(JSON.parse(readFileSync(packageJsonPath, 'utf8')))
      : []),
    ...findForbiddenFiles((name) => existsSync(join(root, name))),
  ];
  if (problems.length > 0) {
    console.error(`Supply-chain settings check failed for ${path}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`Supply-chain settings OK: ${path}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
