import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// The local lint rule `ivu/todo-needs-task` (AGENTS.md section 6, code
// comments): a follow-up marker in a comment must name the task that will
// resolve it, so no follow-up is left without an owner.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const RULE_ID = 'ivu/todo-needs-task';

async function lint(source: string, file = 'apps/api/src/modules/health/probe.ts') {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${file}` });
  return (result?.messages ?? []).filter((message) => message.ruleId === RULE_ID);
}

/** ESLint runs the whole config per test; under CI load 5 s is not enough (as in boundaries.spec.ts). */
const ESLINT_TEST_TIMEOUT_MS = 30_000;

describe('todo-needs-task lint rule', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  it.each([
    ['a bare line marker', '// TODO: add retries\nexport const a = 1;'],
    ['a marker with a colon and no task', '// FIXME fix this later\nexport const a = 1;'],
    ['an XXX marker', '// XXX hack\nexport const a = 1;'],
    ['a marker with a person instead of a task', '// TODO(alice): later\nexport const a = 1;'],
    ['a lower-case task id', '// TODO(m0-8): later\nexport const a = 1;'],
    ['a task id without a number', '// TODO(M0): later\nexport const a = 1;'],
    ['a marker inside a block comment', '/*\n * Notes.\n * TODO later\n */\nexport const a = 1;'],
    ['a marker inside TSDoc', '/** Adds one. FIXME: overflow. */\nexport const a = 1;'],
  ])('reports %s', async (_label, source) => {
    const messages = await lint(source);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toMatch(/TODO\(<task-id>\)/);
  });

  it.each([
    ['a TODO with a task id', '// TODO(M0-8): add retries\nexport const a = 1;'],
    ['a FIXME with a task id', '// FIXME(SEC-01): tighten\nexport const a = 1;'],
    ['a task id with a letter suffix', '// TODO(M1-12a): split\nexport const a = 1;'],
    ['the word in lower case prose', '// The todo list is empty.\nexport const a = 1;'],
    ['a longer word that contains the marker', '// TODOS and XXXL sizes\nexport const a = 1;'],
    ['a marker inside a string, not a comment', "export const a = 'TODO: not a comment';"],
  ])('allows %s', async (_label, source) => {
    expect(await lint(source)).toEqual([]);
  });

  it('reports every bare marker in a comment, after a valid one', async () => {
    const messages = await lint('// TODO(M0-8): first, then TODO second\nexport const a = 1;');

    expect(messages).toHaveLength(1);
  });

  it('applies to plain JavaScript in scripts/ too', async () => {
    const messages = await lint('// TODO: later\nexport const a = 1;\n', 'scripts/ci/example.js');

    expect(messages).toHaveLength(1);
  });
});
