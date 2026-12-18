import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// The repository root holds eslint.config.js; this file is apps/api/src/platform.
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const probePath = `${repoRoot}apps/api/src/platform/boundary-probe.ts`;
const BOUNDARY_MESSAGE = /platform\/ holds shared technical code/;

async function lintProbe(source: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: probePath });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === 'boundaries/dependencies')
    .map((message) => message.message);
}

// Each test starts ESLint, which can take several seconds on a loaded
// machine: 30 s per test in this suite only (no global change).
const ESLINT_TEST_TIMEOUT_MS = 30_000;

describe('platform/ import boundary (ADR-009)', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  it.each([
    ['a module entry point', "import { HealthModule } from '../modules/health/index.js';"],
    [
      'a module internal file',
      "import { HealthController } from '../modules/health/health.controller.js';",
    ],
    ['the app shell', "import { AppModule } from '../app.module.js';"],
  ])('fails lint when platform/ imports %s', async (_label, importLine) => {
    const messages = await lintProbe(`${importLine}\nexport const probe = [];\n`);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(BOUNDARY_MESSAGE);
  });

  it('allows platform/ to import other platform code', async () => {
    const messages = await lintProbe(
      "import { parseConfig } from './config/config.js';\nexport const probe = parseConfig;\n",
    );

    expect(messages).toEqual([]);
  });
});
