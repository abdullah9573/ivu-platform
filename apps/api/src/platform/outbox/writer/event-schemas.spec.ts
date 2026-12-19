import {
  OUTBOX_EVENT_SCHEMAS,
  OutboxPayloadError,
  validateOutboxPayload,
} from './event-schemas.js';

const TENANT = '019b2a00-0000-7000-8000-00000000a001';
const PARENT = '019b2a00-0000-7000-8000-00000000a002';

function errorCode(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof OutboxPayloadError ? error.code : 'unexpected';
  }
}

describe('outbox event schemas (D13, threat model OBX-2)', () => {
  it('registers only ID and code fields, so no event can carry personal data', () => {
    for (const [key, schema] of Object.entries(OUTBOX_EVENT_SCHEMAS)) {
      expect(key).toBe(`${schema.eventType}@${schema.schemaVersion}`);
      expect(schema.eventType).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/);
      for (const [field, kind] of Object.entries(schema.fields)) {
        expect(field).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
        expect(['uuid', 'code']).toContain(kind);
      }
    }
  });

  it('accepts a payload with exactly the registered keys', () => {
    expect(
      validateOutboxPayload('core.tenant.created', 1, 'core.tenant', {
        tenant_id: TENANT,
        parent_tenant_id: PARENT,
        tenant_type: 'country',
      }).eventType,
    ).toBe('core.tenant.created');
  });

  it('refuses unregistered events, unknown or missing keys and free-text values', () => {
    const good = { tenant_id: TENANT, parent_tenant_id: PARENT, tenant_type: 'country' };
    expect(
      errorCode(() => validateOutboxPayload('core.tenant.renamed', 1, 'core.tenant', {})),
    ).toBe('outbox.event_unregistered');
    expect(
      errorCode(() => validateOutboxPayload('core.tenant.created', 2, 'core.tenant', good)),
    ).toBe('outbox.event_unregistered');
    expect(
      errorCode(() => validateOutboxPayload('core.tenant.created', 1, 'core.person', good)),
    ).toBe('outbox.aggregate_type_mismatch');
    expect(
      errorCode(() =>
        validateOutboxPayload('core.tenant.created', 1, 'core.tenant', { ...good, email: 'x' }),
      ),
    ).toBe('outbox.payload_key_unknown');
    expect(
      errorCode(() =>
        validateOutboxPayload('core.tenant.created', 1, 'core.tenant', {
          tenant_id: TENANT,
          tenant_type: 'country',
        }),
      ),
    ).toBe('outbox.payload_key_missing');
    expect(
      errorCode(() =>
        validateOutboxPayload('core.tenant.created', 1, 'core.tenant', {
          ...good,
          tenant_type: 'Example Name With Spaces',
        }),
      ),
    ).toBe('outbox.payload_value_invalid');
    expect(
      errorCode(() =>
        validateOutboxPayload('core.tenant.created', 1, 'core.tenant', {
          ...good,
          tenant_id: 'not-a-uuid',
        }),
      ),
    ).toBe('outbox.payload_value_invalid');
  });
});
