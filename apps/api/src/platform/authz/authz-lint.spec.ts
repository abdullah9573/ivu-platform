import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// The lint rules of Milestone 0 task 13: only platform/authz/openfga talks
// to OpenFGA (threat model FGA-1, FGA-4), and only the one cache-key helper
// builds cache keys (VK-3). The tenant-context rules still apply to the
// exempt files (one no-restricted-syntax setting replaces another).
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));

async function lint(source: string, file: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${file}` });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === 'no-restricted-syntax')
    .map((message) => message.message);
}

const ESLINT_TEST_TIMEOUT_MS = 30_000;
const MODULE_FILE = 'apps/api/src/modules/health/probe.ts';

describe('authorization lint rules (FGA-1, VK-3)', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  it.each([
    [
      'a static import',
      "import { OpenFgaClient } from '@openfga/sdk';\nexport const c = OpenFgaClient;",
    ],
    ['a dynamic import', "export const c = import('@openfga/sdk');"],
  ])('refuses %s of the OpenFGA SDK outside platform/authz/openfga', async (_label, source) => {
    expect(await lint(source, MODULE_FILE)).toEqual([
      expect.stringMatching(/Only platform\/authz\/openfga talks to OpenFGA/),
    ]);
  });

  it('allows a type-only import and the adapter itself', async () => {
    expect(
      await lint(
        "import type { TupleKey } from '@openfga/sdk';\nexport type T = TupleKey;",
        MODULE_FILE,
      ),
    ).toEqual([]);
    expect(
      await lint(
        "import { OpenFgaClient } from '@openfga/sdk';\nexport const c = OpenFgaClient;",
        'apps/api/src/platform/authz/openfga/openfga-clients.ts',
      ),
    ).toEqual([]);
  });

  it.each([
    ['a string key', "export const key = 'ivu:api:authz-context-v2:person:x';"],
    ['a template key', 'const id = "x";\nexport const key = `ivu:api:${id}`;'],
  ])('refuses %s outside the cache-key helper', async (_label, source) => {
    expect(await lint(source, 'apps/api/src/platform/authz/context/probe.ts')).toEqual([
      expect.stringMatching(/cache-keys\.ts \(VK-3\)/),
    ]);
  });

  it('keeps the tenant-context rule in the exempt files', async () => {
    expect(
      await lint(
        "export const q = 'SET LOCAL app.tenant_ids = x';",
        'apps/api/src/platform/cache/cache-keys.ts',
      ),
    ).toEqual([expect.stringMatching(/withTransactionContext\(\) in platform\/db/)]);
  });
});
