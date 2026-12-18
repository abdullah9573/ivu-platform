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

// Each test starts ESLint, which can take several seconds on a loaded
// machine: 30 s per test in this suite only (no global change).
const ESLINT_TEST_TIMEOUT_MS = 30_000;

describe('tenant-context lint rule (D21)', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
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

describe('global-scope import boundary (SEC-1)', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  async function importMessages(source: string, file: string): Promise<string[]> {
    const eslint = new ESLint({ cwd: repoRoot });
    const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${file}` });
    return (result?.messages ?? [])
      .filter((message) => message.ruleId === '@typescript-eslint/no-restricted-imports')
      .map((message) => message.message);
  }

  const MINT =
    "import { authorizeGlobalScope } from '../../platform/db/context/global-scope.js';\nexport const f = authorizeGlobalScope;";

  it('fails a module that imports the global-scope minting function', async () => {
    const messages = await importMessages(MINT, 'apps/api/src/modules/health/probe.ts');

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/platform\/authz/);
  });

  it('allows a type-only import of the authorization', async () => {
    const source =
      "import type { GlobalScopeAuthorization } from '../../platform/db/context/global-scope.js';\nexport type A = GlobalScopeAuthorization;";

    expect(await importMessages(source, 'apps/api/src/modules/health/probe.ts')).toEqual([]);
  });

  it.each([
    'apps/api/src/platform/authz/global-scope-guard.ts',
    'apps/api/src/platform/db/testing/probe.ts',
    'apps/api/src/modules/health/probe.spec.ts',
  ])('allows %s to import it', async (file) => {
    expect(await importMessages(MINT, file)).toEqual([]);
  });
});

describe(
  'test-helper import boundary (PR #17 security review)',
  { timeout: ESLINT_TEST_TIMEOUT_MS },
  () => {
    async function ruleMessages(source: string, file: string, rule: string): Promise<string[]> {
      const eslint = new ESLint({ cwd: repoRoot });
      const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${file}` });
      return (result?.messages ?? [])
        .filter((message) => message.ruleId === rule)
        .map((message) => message.message);
    }

    const HELPER =
      "import { hqContext } from '../../platform/db/testing/tenancy-fixtures.js';\nexport const c = hqContext;";

    it.each([
      'apps/api/src/modules/health/probe.ts',
      'apps/api/src/platform/authz/probe.ts',
      'apps/api/src/platform/db/clients.ts',
    ])('fails production code in %s that imports a testing/ helper', async (file) => {
      const messages = await ruleMessages(HELPER, file, 'no-restricted-imports');

      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/testing\/ helpers are for tests only/);
    });

    it.each([
      'apps/api/src/modules/health/probe.spec.ts',
      'apps/api/src/modules/health/probe.int.spec.ts',
      'apps/api/src/platform/db/testing/other-helper.ts',
    ])('allows %s to import a testing/ helper', async (file) => {
      expect(await ruleMessages(HELPER, file, 'no-restricted-imports')).toEqual([]);
    });

    it.each([
      ['global-scope.js', "export const m = import('../../platform/db/context/global-scope.js');"],
      [
        'a testing/ helper',
        "export const m = import('../../platform/db/testing/tenancy-fixtures.js');",
      ],
    ])('fails a dynamic import of %s', async (_label, source) => {
      const messages = await ruleMessages(
        source,
        'apps/api/src/modules/health/probe.ts',
        'no-restricted-syntax',
      );

      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/dynamic import/);
    });
  },
);
