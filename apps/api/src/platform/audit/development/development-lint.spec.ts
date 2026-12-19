import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

// Only the worker module may import the local audit fakes (decision log
// 2026-12-19, review R2-N2); the other import rules still hold there.

// The repository root holds eslint.config.js; this file is apps/api/src/platform/audit/development.
const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url));
const RULE_MESSAGE = /local audit fakes run only in the development worker/;
const IMPORT =
  "import { InMemoryAuditAnchor } from '../audit/development/in-memory-anchor.js';\nexport const probe = InMemoryAuditAnchor;\n";

async function lintProbe(relativePath: string, source: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(source, { filePath: `${repoRoot}${relativePath}` });
  return (result?.messages ?? []).map((message) => message.message);
}

// ESLint can take several seconds to start on a loaded machine.
const ESLINT_TEST_TIMEOUT_MS = 30_000;

describe('local audit fakes import rule (R2-N2)', { timeout: ESLINT_TEST_TIMEOUT_MS }, () => {
  it('fails lint when other production code imports the fakes', async () => {
    const messages = await lintProbe('apps/api/src/platform/outbox/probe.ts', IMPORT);

    expect(messages.some((message) => RULE_MESSAGE.test(message))).toBe(true);
  });

  it('allows the worker module to import them', async () => {
    const messages = await lintProbe('apps/api/src/platform/worker/worker.module.ts', IMPORT);

    expect(messages.filter((message) => RULE_MESSAGE.test(message))).toEqual([]);
  });

  it('still refuses testing/ helpers and Ciphertext creation in other code', async () => {
    const messages = await lintProbe(
      'apps/api/src/platform/outbox/probe.ts',
      "import { createCiphertextFromKeyStore } from '../audit/encryption/envelope.js';\nimport { FakeKeyStore } from '../audit/testing/fake-key-store.js';\nexport const probe = [createCiphertextFromKeyStore, FakeKeyStore];\n",
    );

    expect(messages.some((message) => /Only key-store code/.test(message))).toBe(true);
    expect(messages.some((message) => /testing\/ helpers are for tests only/.test(message))).toBe(
      true,
    );
  });

  it('refuses the fakes in key-store code too, which may still create a Ciphertext (R3-7)', async () => {
    const fakes = await lintProbe(
      'apps/api/src/platform/key-store/probe.ts',
      "import { InMemoryAuditAnchor } from '../audit/development/in-memory-anchor.js';\nexport const probe = InMemoryAuditAnchor;\n",
    );
    expect(fakes.some((message) => RULE_MESSAGE.test(message))).toBe(true);

    const ciphertext = await lintProbe(
      'apps/api/src/platform/key-store/probe.ts',
      "import { createCiphertextFromKeyStore } from '../audit/encryption/envelope.js';\nexport const probe = createCiphertextFromKeyStore;\n",
    );
    expect(ciphertext).toEqual([]);
  });

  it('refuses a dynamic import of the fakes (R3-7)', async () => {
    const messages = await lintProbe(
      'apps/api/src/platform/outbox/probe.ts',
      "export const probe = () => import('../audit/development/in-memory-anchor.js');\n",
    );

    expect(
      messages.some((message) => /No dynamic import of platform\/audit\/development/.test(message)),
    ).toBe(true);
  });

  it('refuses a dynamic import through ./development/ or a computed path (R4-SN1)', async () => {
    const relative = await lintProbe(
      'apps/api/src/platform/audit/probe.ts',
      "export const probe = () => import('./development/in-memory-anchor.js');\n",
    );
    expect(
      relative.some((message) => /No dynamic import of platform\/audit\/development/.test(message)),
    ).toBe(true);

    const computed = await lintProbe(
      'apps/api/src/platform/outbox/probe.ts',
      "const folder = 'development';\nexport const probe = () => import(`../audit/${folder}/in-memory-anchor.js`);\n",
    );
    expect(computed.some((message) => /plain string path/.test(message))).toBe(true);
  });

  it('refuses a dynamic import whose path is a variable or any expression (R5-N3, R5-S1)', async () => {
    for (const source of [
      "const path = '../audit/development/in-memory-anchor.js';\nexport const probe = () => import(path);\n",
      "export const probe = () => import('../audit/' + 'development/in-memory-anchor.js');\n",
    ]) {
      const messages = await lintProbe('apps/api/src/platform/outbox/probe.ts', source);
      expect(messages.some((message) => /plain string path/.test(message))).toBe(true);
    }
    const plain = await lintProbe(
      'apps/api/src/platform/outbox/probe.ts',
      "export const probe = () => import('../alerts/alerts.js');\n",
    );
    expect(plain.filter((message) => /plain string path/.test(message))).toEqual([]);
  });
});
