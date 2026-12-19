import { AnchorRegressionError, type AnchoredHead } from '../anchoring/audit-anchor.js';
import { InMemoryAuditAnchor } from './in-memory-anchor.js';

const TENANT = '01900000-0000-7000-8000-00000000000a';

function head(sealNo: bigint): AnchoredHead {
  return {
    tenantId: TENANT,
    sealNo,
    sealHash: Buffer.alloc(32, Number(sealNo)),
    keyId: 'local-fake:0000000000000000',
    signature: Buffer.alloc(64),
  };
}

describe('audit anchor contract (D12, PR #16 security re-review S1)', () => {
  it('accepts strictly increasing seal numbers per stream', async () => {
    const anchor = new InMemoryAuditAnchor({ environment: 'test' });

    await anchor.publish('local', [head(1n)]);
    await anchor.publish('local', [head(3n)]);

    expect((await anchor.latestHeads('local')).get(TENANT)?.sealNo).toBe(3n);
  });

  it.each([
    ['the same seal number again', 2n],
    ['a lower seal number', 1n],
  ])('refuses %s, so a rewritten tail cannot hide behind it', async (_label, sealNo) => {
    const anchor = new InMemoryAuditAnchor({ environment: 'test' });
    await anchor.publish('local', [head(2n)]);

    await expect(anchor.publish('local', [head(sealNo)])).rejects.toThrow(AnchorRegressionError);
    expect((await anchor.latestHeads('local')).get(TENANT)?.sealNo).toBe(2n);
  });

  it('keeps clusters apart', async () => {
    const anchor = new InMemoryAuditAnchor({ environment: 'test' });
    await anchor.publish('local', [head(2n)]);

    await expect(anchor.publish('other', [head(1n)])).resolves.toBeUndefined();
  });

  it('refuses to run outside development and test (R2-D5)', () => {
    for (const environment of ['production', 'staging', '']) {
      expect(() => new InMemoryAuditAnchor({ environment })).toThrow(/only in development or test/);
    }
    expect(() => new InMemoryAuditAnchor({ environment: 'development' })).not.toThrow();
  });
});
