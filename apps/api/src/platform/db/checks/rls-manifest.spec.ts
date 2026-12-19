import { RLS_MANIFEST } from './rls-manifest.js';

describe('RLS manifest rules (D3)', () => {
  it('declares a tenant-key exception only for the outbox relay index (R2-N1)', () => {
    const exceptions = RLS_MANIFEST.filter((entry) => (entry.tenantKeyExceptions ?? []).length > 0);

    expect(
      exceptions.map((entry) => [entry.table, entry.kind, entry.tenantKeyExceptions, entry.grants]),
    ).toEqual([
      [
        'core.outbox',
        'T',
        [{ index: 'outbox_relay_idx', columns: ['writer_xid', 'id'] }],
        { app_outbox_relay: ['SELECT'] },
      ],
    ]);
  });
});
