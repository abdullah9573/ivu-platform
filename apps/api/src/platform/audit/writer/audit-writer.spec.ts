import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { AUDIT_EVENT_WRITER_COLUMNS } from '../../db/checks/rls-manifest.js';
import { analyzeStatement } from '../../db/guard/cross-module-guard.js';
import {
  AUDIT_EVENT_INSERT_COLUMNS,
  auditEventRow,
  auditEventsInsert,
  type AuditEventInput,
} from './audit-writer.js';
import { isEnvelope, type Ciphertext } from '../encryption/envelope.js';
import { FakeKeyStore } from '../testing/fake-key-store.js';
import { DetailSchemaError, type AuditDetailSchema } from './detail-schemas.js';

const TENANT = '01900000-0000-7000-8000-00000000000a';

const INPUT: AuditEventInput = {
  tenantId: TENANT,
  occurredAt: new Date('2026-12-18T10:00:00Z'),
  category: 'admin',
  action: 'core.tenant.created',
  outcome: 'success',
  actor: { type: 'person', id: '01900000-0000-7000-8000-0000000000a1' },
};

const SCHEMA: AuditDetailSchema = {
  action: 'core.tenant.created',
  schemaVersion: 1,
  allowedKeys: ['tenant_type'],
  jsonSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { tenant_type: { enum: ['region', 'country'] } },
  },
};

/** A value that only looks like key-store output (the brand is cast away). */
function forge(bytes: Buffer): Ciphertext {
  return { keyId: 'ctx:2026-12', bytes } as unknown as Ciphertext;
}

const storeSync: { ip: Ciphertext; otherMonth: Ciphertext } = {} as never;

beforeAll(async () => {
  const store = new FakeKeyStore();
  storeSync.ip = await store.encrypt('ctx:2026-12', Buffer.from('203.0.113.7'));
  storeSync.otherMonth = await store.encrypt('ctx:2026-11', Buffer.from('Example Agent'));
});

describe('audit writer (D12, data model 2.19.6)', () => {
  // A pool that never connects: only used to render SQL.
  const db = drizzle({ client: new pg.Pool() });

  it('never names id, writer_xid or recorded_at, so their defaults always apply', () => {
    expect(AUDIT_EVENT_INSERT_COLUMNS).not.toContain('id');
    expect(AUDIT_EVENT_INSERT_COLUMNS).not.toContain('writer_xid');
    expect(AUDIT_EVENT_INSERT_COLUMNS).not.toContain('recorded_at');
    const { sql } = db.insert(auditEventsInsert).values(auditEventRow(INPUT)).toSQL();
    expect(sql).not.toMatch(/"(?:id|writer_xid|recorded_at)"/);
  });

  it('declares exactly the columns the RLS manifest grants to writers', () => {
    expect([...AUDIT_EVENT_INSERT_COLUMNS].sort()).toEqual([...AUDIT_EVENT_WRITER_COLUMNS].sort());
  });

  it('renders the plain INSERT that the cross-module guard allows (D9)', () => {
    const { sql } = db.insert(auditEventsInsert).values(auditEventRow(INPUT)).toSQL();

    expect(analyzeStatement(sql).isAllowedAuditInsert).toBe(true);
  });

  it('stores registered plain details as RFC 8785 canonical JSON bytes', () => {
    const row = auditEventRow(
      {
        ...INPUT,
        details: { kind: 'plain', schemaVersion: 1, values: { tenant_type: 'country' } },
      },
      { detailSchemas: [SCHEMA] },
    );

    expect(row.details?.toString('utf8')).toBe('{"tenant_type":"country"}');
    expect(row.detailsDekId).toBeNull();
  });

  it('refuses plain details for an unregistered action before anything is sent', () => {
    expect(() =>
      auditEventRow({
        ...INPUT,
        details: { kind: 'plain', schemaVersion: 1, values: { tenant_type: 'country' } },
      }),
    ).toThrow(DetailSchemaError);
  });

  it('refuses personal data in plain details (an email under an unknown key)', () => {
    expect(() =>
      auditEventRow(
        {
          ...INPUT,
          details: {
            kind: 'plain',
            schemaVersion: 1,
            values: { tenant_type: 'country', email: 'person@example.com' },
          },
        },
        { detailSchemas: [SCHEMA] },
      ),
    ).toThrow(DetailSchemaError);
  });

  it('stores encrypted details and source context as key-store envelopes with their key ids', async () => {
    const store = new FakeKeyStore();
    const row = auditEventRow({
      ...INPUT,
      details: {
        kind: 'encrypted',
        schemaVersion: 2,
        ciphertext: await store.encrypt('dek:example', Buffer.from('{"note":"x"}')),
      },
      sourceContext: {
        sourceIp: await store.encrypt('ctx:2026-12', Buffer.from('203.0.113.7')),
        userAgent: await store.encrypt('ctx:2026-12', Buffer.from('Example Agent')),
      },
    });

    expect(row).toMatchObject({
      schemaVersion: 2,
      detailsDekId: 'dek:example',
      contextKeyId: 'ctx:2026-12',
    });
    expect(isEnvelope(row.details!)).toBe(true);
    expect(isEnvelope(row.srcIpEnc!)).toBe(true);
    expect(row.srcIpEnc!.includes(Buffer.from('203.0.113.7'))).toBe(false);
  });

  it('refuses plaintext posing as ciphertext, mixed context keys and a details key outside dek:', () => {
    expect(() =>
      auditEventRow({
        ...INPUT,
        sourceContext: {
          sourceIp: forge(Buffer.from('{"ip":"203.0.113.7"}')),
        },
      }),
    ).toThrow('audit.envelope_invalid');
    expect(() =>
      auditEventRow({
        ...INPUT,
        sourceContext: {
          sourceIp: storeSync.ip,
          userAgent: storeSync.otherMonth,
        },
      }),
    ).toThrow('audit.context_key_invalid');
    expect(() =>
      auditEventRow({
        ...INPUT,
        details: { kind: 'encrypted', schemaVersion: 1, ciphertext: storeSync.ip },
      }),
    ).toThrow('audit.details_key_invalid');
  });

  it.each([
    ['an invalid date', new Date(Number.NaN)],
    ['a date before 2000', new Date('1999-12-31T23:59:59Z')],
    ['a date after 2200', new Date('2200-01-02T00:00:00Z')],
  ])('refuses %s as occurredAt (it could not be sealed)', (_label, occurredAt) => {
    expect(() => auditEventRow({ ...INPUT, occurredAt })).toThrow('audit.occurred_at_range');
  });

  it('requires an actor id for every actor type except system', () => {
    expect(() => auditEventRow({ ...INPUT, actor: { type: 'person', id: null } })).toThrow(
      'audit.actor_id_required',
    );
    expect(() => auditEventRow({ ...INPUT, actor: { type: 'system', id: null } })).not.toThrow();
  });
});
