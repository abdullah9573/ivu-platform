import {
  AUDIT_EVENT_FIELDS,
  EMPTY_TREE_ROOT,
  encodeEventV1,
  eventHash,
  GENESIS_SEAL_HASH,
  leafHash,
  merkleRoot,
  sealHash,
  type AuditEventRecord,
  type SealContent,
} from './encoding.js';

const TENANT = '01900000-0000-7000-8000-00000000000a';

function event(overrides: Partial<AuditEventRecord> = {}): AuditEventRecord {
  const base = Object.fromEntries(AUDIT_EVENT_FIELDS.map((field) => [field.name, null]));
  return {
    ...base,
    tenant_id: TENANT,
    id: '01900000-0000-7000-8000-0000000000e1',
    writer_xid: 1234n,
    occurred_at: 1_766_000_000_000_000n,
    recorded_at: 1_766_000_000_000_500n,
    schema_version: 1n,
    category: 'admin',
    action: 'core.tenant.created',
    outcome: 'success',
    severity: 'info',
    actor_type: 'person',
    actor_id: '01900000-0000-7000-8000-0000000000a1',
    ...overrides,
  } as AuditEventRecord;
}

function seal(overrides: Partial<SealContent> = {}): SealContent {
  return {
    clusterCode: 'local',
    tenantId: TENANT,
    sealNo: 1n,
    firstSeq: 1n,
    lastSeq: 2n,
    eventCount: 2n,
    xidFrom: 0n,
    xidTo: 99n,
    merkleRoot: Buffer.alloc(32, 1),
    prevSealHash: GENESIS_SEAL_HASH,
    periodStart: 1n,
    periodEnd: 2n,
    sealedAt: 2n,
    keyId: 'local-fake:test',
    algorithm: 'ed25519',
    ...overrides,
  };
}

describe('canonical event encoding v1 (D12)', () => {
  it('is deterministic for the same typed values', () => {
    expect(encodeEventV1(event())).toEqual(encodeEventV1(event()));
  });

  it.each(AUDIT_EVENT_FIELDS.map((field) => field.name))(
    'changes the hash when %s changes',
    (name) => {
      const field = AUDIT_EVENT_FIELDS.find((item) => item.name === name)!;
      const changed: Record<string, unknown> = {
        uuid: '01900000-0000-7000-8000-0000000000ff',
        text: 'changed_value',
        int: 7n,
        micros: 42n,
        xid: 99n,
        bytes: Buffer.from([9, 9]),
      };
      const before = eventHash(event());
      const after = eventHash(event({ [name]: changed[field.type] } as Partial<AuditEventRecord>));

      expect(after.equals(before)).toBe(false);
    },
  );

  it('tells a NULL apart from an empty value', () => {
    expect(
      eventHash(event({ reason_code: null })).equals(eventHash(event({ reason_code: '' }))),
    ).toBe(false);
  });

  it('hashes the exact UTF-8 bytes, so a different Unicode form gives a different hash', () => {
    expect(
      eventHash(event({ reason_code: 'e\u0301' })).equals(
        eventHash(event({ reason_code: '\u00e9' })),
      ),
    ).toBe(false);
  });

  it('refuses a value of the wrong type instead of hashing it', () => {
    expect(() => encodeEventV1(event({ writer_xid: '12' as never }))).toThrow(/writer_xid/);
  });
});

describe('Merkle tree (RFC 6962 layout)', () => {
  it('has the hash of the empty string as the root of no leaves', () => {
    expect(merkleRoot([]).toString('hex')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(EMPTY_TREE_ROOT).toEqual(merkleRoot([]));
  });

  it('detects a reordered, missing or changed leaf', () => {
    const leaves = [1, 2, 3, 4, 5].map((seq) =>
      leafHash(TENANT, BigInt(seq), Buffer.alloc(32, seq)),
    );
    const root = merkleRoot(leaves);

    expect(merkleRoot([leaves[1]!, leaves[0]!, ...leaves.slice(2)]).equals(root)).toBe(false);
    expect(merkleRoot(leaves.slice(0, 4)).equals(root)).toBe(false);
    expect(merkleRoot([...leaves.slice(0, 4), Buffer.alloc(32)]).equals(root)).toBe(false);
  });

  it('binds the stream and the sequence number into each leaf', () => {
    const hash = Buffer.alloc(32, 7);

    expect(leafHash(TENANT, 1n, hash).equals(leafHash(TENANT, 2n, hash))).toBe(false);
    expect(
      leafHash(TENANT, 1n, hash).equals(leafHash('01900000-0000-7000-8000-00000000000b', 1n, hash)),
    ).toBe(false);
  });
});

describe('seal hash', () => {
  it('covers every sealed field, including the previous seal hash', () => {
    const before = sealHash(seal());

    expect(sealHash(seal({ prevSealHash: Buffer.alloc(32, 2) })).equals(before)).toBe(false);
    expect(sealHash(seal({ lastSeq: 3n, eventCount: 3n })).equals(before)).toBe(false);
    expect(sealHash(seal({ xidTo: 100n })).equals(before)).toBe(false);
    expect(sealHash(seal({ keyId: 'other' })).equals(before)).toBe(false);
    expect(sealHash(seal()).equals(before)).toBe(true);
  });
});
