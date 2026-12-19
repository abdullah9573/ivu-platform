import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFakeSigner, DEV_SIGNING_KEY_FILE } from './local-fake-signer.js';

describe('local fake audit signer (threat model AUD-3, until the KMS key in Milestone 1)', () => {
  const message = Buffer.alloc(32, 5);

  it('produces signatures its own verifier accepts', async () => {
    const { signer, verifier } = createLocalFakeSigner({ environment: 'test' });
    const signature = await signer.sign(message);

    await expect(verifier.verify(signer.keyId, message, signature)).resolves.toBe(true);
  });

  it('rejects a changed message, a changed signature and an unknown key', async () => {
    const { signer, verifier } = createLocalFakeSigner({ environment: 'test' });
    const signature = await signer.sign(message);
    const flipped = Buffer.from(signature);
    flipped[0] = flipped[0]! ^ 1;

    await expect(verifier.verify(signer.keyId, Buffer.alloc(32, 6), signature)).resolves.toBe(
      false,
    );
    await expect(verifier.verify(signer.keyId, message, flipped)).resolves.toBe(false);
    await expect(verifier.verify('local-fake:other', message, signature)).resolves.toBe(false);
  });

  it('uses a new random key per instance, never committed key material', () => {
    const first = createLocalFakeSigner({ environment: 'test' });
    const second = createLocalFakeSigner({ environment: 'test' });

    expect(first.signer.keyId).not.toBe(second.signer.keyId);
    expect(first.signer.keyId).toMatch(/^local-fake:[0-9a-f]{16}$/);
  });

  it.each(['production', 'staging', ''])(
    'refuses to start when the environment is %j',
    (environment) => {
      expect(() => createLocalFakeSigner({ environment })).toThrow(/never in production/);
    },
  );

  it('keeps a development key across restarts in a private file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ivu-audit-key-'));
    try {
      const keyFile = join(dir, 'nested', 'audit-dev-signing-key.json');
      const first = createLocalFakeSigner({ environment: 'development', keyFile });
      const signature = await first.signer.sign(message);
      const second = createLocalFakeSigner({ environment: 'development', keyFile });

      expect(second.signer.keyId).toBe(first.signer.keyId);
      await expect(second.verifier.verify(first.signer.keyId, message, signature)).resolves.toBe(
        true,
      );
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('places the default development key file in the git-ignored apps/api/.local folder', () => {
    expect(DEV_SIGNING_KEY_FILE).toMatch(/apps\/api\/\.local\/audit-dev-signing-key\.json$/);
  });
});
