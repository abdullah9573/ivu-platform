import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The requirement-to-test evidence register (Milestone 1 task 61; SRS §20
// "requirement ID → test case → owner → evidence → status → defect"; go-live
// gate (f)) must stay true: every test a row names must still exist, every
// requirement in scope (architecture section 10's Phase 0 and Phase 1 rows,
// the go-live gates and their "Also before go-live" paragraph; README, Scope)
// needs a row, and each row follows the status rules of
// docs/traceability/register/README.md. A renamed or deleted test, or a
// requirement added to the scope without a row, fails here.

const ROOT = new URL('../../../', import.meta.url);
const REGISTER = new URL('docs/traceability/register/', ROOT);
const ARCHITECTURE = new URL('docs/architecture/01-tech-stack-and-architecture.md', ROOT);

const STATUSES = ['proven', 'partly', 'not yet', 'later phase'] as const;
type Status = (typeof STATUSES)[number];

/** IDs section 10 mentions without placing them in scope (README, Scope). */
const MENTIONED_NOT_IN_SCOPE = ['OPS-10', 'HEF-15'];

/** Milestone question references such as `Q-30` look like IDs but are not requirements. */
const QUESTION_REF = /^Q-\d{2}$/;

/** A later-phase row names the phase or the go-live milestone it waits for. */
const LATER_PHASE = /\bPhase \d\b|\bgo-live milestone\b/;

/** One requirement ID as a row names it. */
const ROW_ID = /^[A-Z]+(?:-[A-Z]+)?-\d{2}$/;

interface TestRef {
  readonly file: string;
  readonly name: string;
}

interface Row {
  readonly source: string;
  readonly id: string;
  readonly tests: readonly TestRef[];
  readonly status: string;
  readonly defect: string;
}

const ID_TOKEN = /[A-Z]+(?:-[A-Z]+)?-\d{2}(?:\.\.\d{2}|\/\d{2})?/g;

/** Expands `FMS-01..09` and `REG-01/02` into their single IDs. */
export function expandIds(token: string): string[] {
  const match = /^(.*-)(\d{2})(?:(\.\.|\/)(\d{2}))?$/.exec(token);
  if (match === null) return [token];
  const [, prefix, first, separator, last] = match;
  if (separator === undefined || last === undefined) return [token];
  if (separator === '/') return [`${prefix}${first}`, `${prefix}${last}`];
  const ids: string[] = [];
  for (let n = Number(first); n <= Number(last); n += 1) {
    ids.push(`${prefix}${String(n).padStart(2, '0')}`);
  }
  return ids;
}

/**
 * The requirement IDs the Phase 1 pilot must prove (README, Scope): architecture
 * section 10's Phase 0 and Phase 1 rows, the SRS column of the go-live gates
 * (10.1) and its "Also before go-live" paragraph.
 */
function phaseOneScope(): Set<string> {
  const text = readFileSync(ARCHITECTURE, 'utf8');
  const lines = text.split('\n');
  const phaseRows = ['| **0. Foundation**', '| **1. HQ + direct franchise'].map((start) =>
    lines.find((line) => line.startsWith(start)),
  );
  const alsoBefore = lines.find((line) => line.startsWith('Also before go-live'));
  const gatesStart = text.indexOf('### 10.1 Go-live gates');
  const gatesEnd = text.indexOf('\nAlso before go-live', gatesStart);
  if (phaseRows.includes(undefined) || alsoBefore === undefined || gatesStart < 0 || gatesEnd < 0) {
    throw new Error('architecture section 10 changed shape: update the register check');
  }
  const gateSrsCells = text
    .slice(gatesStart, gatesEnd)
    .split('\n')
    .filter((line) => line.startsWith('| ('))
    .map((line) => line.split('|')[3] ?? '');
  const tokens = [...(phaseRows as string[]), alsoBefore, ...gateSrsCells].flatMap(
    (part) => part.match(ID_TOKEN) ?? [],
  );
  const ids = new Set(tokens.flatMap(expandIds).filter((id) => !QUESTION_REF.test(id)));
  for (const id of MENTIONED_NOT_IN_SCOPE) ids.delete(id);
  return ids;
}

function parseTests(cell: string, source: string): TestRef[] {
  if (cell === 'none') return [];
  return cell.split('<br>').map((item) => {
    const match = /^`([^`]+)` :: (.+)$/.exec(item.trim());
    if (match === null) throw new Error(`${source}: a test is not \`path\` :: name: ${item}`);
    return { file: match[1]!, name: match[2]!.trim() };
  });
}

/** Every row of every register file (README excepted). */
function registerRows(): Row[] {
  return readdirSync(REGISTER)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .flatMap((name) =>
      readFileSync(new URL(name, REGISTER), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('| ') && !line.startsWith('| ID |'))
        .map((line) => {
          const cells = line.slice(2, -2).split(' | ');
          if (cells.length !== 7)
            throw new Error(`${name}: a row has ${cells.length} cells: ${line}`);
          return {
            source: name,
            id: cells[0]!.trim(),
            tests: parseTests(cells[2]!.trim(), name),
            status: cells[5]!.trim(),
            defect: cells[6]!.trim(),
          };
        }),
    );
}

/** A test file path from the repository root: no `..`, a spec or test suffix. */
const TEST_FILE =
  /^(?:apps|packages|scripts)\/(?:(?!\.\.)[\w.@-]+\/)*[\w.-]+\.(?:spec|test)\.(?:ts|tsx|js)$/;

/** A `describe`, `it` or `test` call: its modifiers (such as `.each`), quote and title. */
const TEST_CALL = /\b(?:describe|it|test)((?:\.\w+)*)\(\s*(['"`])((?:(?!\2)[^\\]|\\.)*)\2/g;

/** True when the source has a `describe`, `it` or `test` titled exactly `name`; a skipped or todo test does not count. */
function hasTitle(source: string, name: string): boolean {
  // A commented-out test is not a test.
  const live = source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
    .join('\n');
  // One literal regex captures every call and its title; the titles are
  // compared as plain strings, so no RegExp is built from register text.
  for (const match of live.matchAll(TEST_CALL)) {
    const modifiers = match[1] ?? '';
    if (/\.(?:skip|todo)\b/.test(modifiers)) continue;
    if (match[3] === name) return true;
  }
  return false;
}

/** What is wrong with one row under the status rules, or nothing. */
function ruleProblem(row: Row): string | undefined {
  if (!ROW_ID.test(row.id)) return `not a requirement ID: ${row.id}`;
  if (!(STATUSES as readonly string[]).includes(row.status)) return `unknown status ${row.status}`;
  const status = row.status as Status;
  const hasTests = row.tests.length > 0;
  const hasDefect = row.defect !== '' && row.defect !== 'none';
  if ((status === 'proven' || status === 'partly') && !hasTests) return `${status} without a test`;
  if (status !== 'proven' && !hasDefect) return `${status} without a defect or follow-up`;
  if (status === 'later phase' && !LATER_PHASE.test(row.defect))
    return 'later phase without its phase';
  return undefined;
}

describe('the requirement-to-test evidence register (M1-61, SRS §20)', () => {
  const rows = registerRows();

  it('reads the Phase 1 scope from architecture section 10', () => {
    expect(expandIds('FMS-01..03')).toEqual(['FMS-01', 'FMS-02', 'FMS-03']);
    expect(expandIds('REG-01/02')).toEqual(['REG-01', 'REG-02']);
    expect(hasTitle("it('a (B-01)', () => {})", 'a (B-01)')).toBe(true);
    expect(hasTitle("it.skip('a (B-01)', () => {})", 'a (B-01)')).toBe(false);
    expect(hasTitle("// it('a (B-01)', () => {})", 'a (B-01)')).toBe(false);
    expect(phaseOneScope().size).toBeGreaterThan(60);
  });

  it('has exactly one row for every requirement in scope', () => {
    const ids = rows.map((row) => row.id);
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
    expect(duplicates).toEqual([]);
    const missing = [...phaseOneScope()].filter((id) => !ids.includes(id)).sort();
    expect(missing).toEqual([]);
  });

  it('follows the status rules on every row', () => {
    const problems = rows
      .map((row) => [row.source, row.id, ruleProblem(row)] as const)
      .filter(([, , problem]) => problem !== undefined);
    expect(problems).toEqual([]);
  });

  it('names only test files and test names that exist', () => {
    const missing: string[] = [];
    for (const row of rows) {
      for (const test of row.tests) {
        const file = new URL(test.file, ROOT);
        if (!TEST_FILE.test(test.file)) {
          missing.push(`${row.id}: not a test file ${test.file}`);
        } else if (!existsSync(file)) {
          missing.push(`${row.id}: no file ${test.file}`);
        } else if (!hasTitle(readFileSync(file, 'utf8'), test.name)) {
          missing.push(`${row.id}: no test "${test.name}" in ${test.file}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
