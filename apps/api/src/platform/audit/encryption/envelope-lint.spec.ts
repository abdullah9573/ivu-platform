import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// Only key-store code (and tests) may create a Ciphertext (threat model
// AUD-5, PR #16 security re-review): an ESLint rule refuses any other import
// of createCiphertextFromKeyStore from encryption/envelope.ts.

// The repository root holds eslint.config.js; this file is apps/api/src/platform/audit/encryption.
const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url));
const RULE_MESSAGE = /Only key-store code may create a Ciphertext/;

async function lintProbe(relativePath: string, source: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${relativePath}` });
  return (result?.messages ?? []).map((message) => message.message);
}

// Each test starts ESLint, which can take several seconds on a loaded
// machine: 30 s per test in this suite only (no global change).
const ESLINT_TEST_TIMEOUT_MS = 30_000;

describe('createCiphertextFromKeyStore import rule', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  it('fails lint when production code imports createCiphertextFromKeyStore', async () => {
    const messages = await lintProbe(
      'apps/api/src/platform/audit/writer/probe.ts',
      "import { createCiphertextFromKeyStore } from '../encryption/envelope.js';\nexport const probe = createCiphertextFromKeyStore;\n",
    );

    expect(messages.some((message) => RULE_MESSAGE.test(message))).toBe(true);
  });

  it('fails lint when a module re-exports it', async () => {
    const messages = await lintProbe(
      'apps/api/src/modules/health/probe.ts',
      "export { createCiphertextFromKeyStore } from '../../platform/audit/encryption/envelope.js';\n",
    );

    expect(messages.some((message) => RULE_MESSAGE.test(message))).toBe(true);
  });

  it('allows the other envelope exports anywhere', async () => {
    const messages = await lintProbe(
      'apps/api/src/platform/audit/writer/probe.ts',
      "import { isEnvelope, type Ciphertext } from '../encryption/envelope.js';\nexport const probe: (c: Ciphertext) => boolean = (c) => isEnvelope(c.bytes);\n",
    );

    expect(messages.filter((message) => RULE_MESSAGE.test(message))).toEqual([]);
  });

  it('allows key-store code to import it', async () => {
    const messages = await lintProbe(
      'apps/api/src/platform/key-store/probe.ts',
      "import { createCiphertextFromKeyStore } from '../audit/encryption/envelope.js';\nexport const probe = createCiphertextFromKeyStore;\n",
    );

    expect(messages.filter((message) => RULE_MESSAGE.test(message))).toEqual([]);
  });
});
