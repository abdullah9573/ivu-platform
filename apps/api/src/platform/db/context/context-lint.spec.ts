import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// The lint rule that keeps `SET LOCAL` and `set_config` inside the one
// context helper (database design D21, threat model PG-3).
const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url));
const RULE_MESSAGE = /withTransactionContext\(\) in platform\/db/;

async function lint(source: string, file: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${file}` });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === 'no-restricted-syntax')
    .map((message) => message.message);
}

describe('tenant-context lint rule (D21)', () => {
  it.each([
    ['a SET LOCAL string', "export const q = 'SET LOCAL app.tenant_ids = x';"],
    ['a lower-case set local string', "export const q = 'set  local app.person_id = x';"],
    ['a set_config call in a template', 'export const q = `SELECT set_config(${1}, true)`;'],
    ['a session-level SET of an app setting', "export const q = 'SET app.tenant_ids = x';"],
    ['SET SESSION', "export const q = 'SET SESSION app.scope_all = on';"],
    ['a RESET of an app setting', "export const q = 'RESET app.person_id';"],
    [
      'a SET LOCAL built in a template literal',
      'const name = "tenant_ids";\nexport const q = `SET LOCAL app.${name} = x`;',
    ],
    [
      'a SET of an app setting split across template parts',
      'const v = "x";\nexport const q = `SET ${""}app.scope_all = ${v}`;',
    ],
  ])('fails %s outside the helper', async (_label, source) => {
    const messages = await lint(source, 'apps/api/src/modules/health/probe.ts');

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(RULE_MESSAGE);
  });

  it('does not flag unrelated SET statements', async () => {
    const messages = await lint(
      "export const q = 'SET statement_timeout = 1000';",
      'apps/api/src/modules/health/probe.ts',
    );

    expect(messages).toEqual([]);
  });

  it('allows the helper itself', async () => {
    const messages = await lint(
      "export const q = 'SET LOCAL app.scope_all = off';",
      'apps/api/src/platform/db/context/transaction-context.ts',
    );

    expect(messages).toEqual([]);
  });
});
