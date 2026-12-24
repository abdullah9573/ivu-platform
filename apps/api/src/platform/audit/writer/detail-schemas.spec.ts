import {
  AUDIT_DETAIL_SCHEMAS,
  DetailSchemaError,
  validatePlainDetails,
  type AuditDetailSchema,
} from './detail-schemas.js';

const SCHEMA: AuditDetailSchema = {
  action: 'core.tenant.created',
  schemaVersion: 1,
  allowedKeys: ['parent_tenant_id', 'tenant_type', 'child_count', 'is_active'],
  jsonSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['tenant_type'],
    properties: {
      parent_tenant_id: { type: 'string', format: 'uuid' },
      tenant_type: { enum: ['region', 'country'] },
      child_count: { type: 'integer' },
      is_active: { type: 'boolean' },
    },
  },
};

describe('plain audit details (D12, threat model AUD-5)', () => {
  it('accepts IDs and codes that match the registered schema', () => {
    expect(() =>
      validatePlainDetails(SCHEMA, {
        parent_tenant_id: '01900000-0000-7000-8000-00000000000a',
        tenant_type: 'country',
        child_count: 3,
        is_active: true,
      }),
    ).not.toThrow();
  });

  it.each([
    [
      'an unregistered key holding personal data',
      { tenant_type: 'country', email: 'a@example.com' },
    ],
    ['a value that is not a UUID', { tenant_type: 'country', parent_tenant_id: 'Example Seller' }],
    ['a value outside the enum', { tenant_type: 'franchise' }],
    ['a nested object', { tenant_type: 'country', is_active: { value: true } }],
    ['a fractional integer', { tenant_type: 'country', child_count: 1.5 }],
    ['a missing required key', { is_active: true }],
  ])('refuses %s', (_label, values) => {
    expect(() => validatePlainDetails(SCHEMA, values as never)).toThrow(DetailSchemaError);
  });

  it('refuses a schema that uses a keyword outside the supported subset (fail closed)', () => {
    const loose: AuditDetailSchema = {
      ...SCHEMA,
      allowedKeys: ['tenant_type'],
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { tenant_type: { type: 'string', pattern: '.*' } as never },
      },
    };

    expect(() => validatePlainDetails(loose, { tenant_type: 'x' })).toThrow(/unsupported/);
  });

  it('refuses a schema whose properties differ from its allowed keys', () => {
    expect(() =>
      validatePlainDetails({ ...SCHEMA, allowedKeys: ['tenant_type'] }, { tenant_type: 'country' }),
    ).toThrow('audit.details_schema_keys_mismatch');
  });

  it('reports fixed codes that never echo a key or a value', () => {
    let message = '';
    try {
      validatePlainDetails(SCHEMA, { tenant_type: 'country', person_email: 'a@example.com' });
    } catch (error) {
      message = (error as DetailSchemaError).message;
    }

    expect(message).toBe('audit.details_key_not_registered');
  });

  it('registers only the tenant-tree, policy-guard, franchise lifecycle, enrollment-gate, incident query, refused-webhook, reviewer-download and lead-limit actions, each with its migration row', () => {
    expect(
      AUDIT_DETAIL_SCHEMAS.map((schema) => `${schema.action}@${schema.schemaVersion}`),
    ).toEqual([
      'core.tenant.created@1',
      'core.tenant.reparented@1',
      'core.authz.denied@1',
      'core.global_scope.used@1',
      'core.tenant.status_changed@1',
      'core.tenant.status_change_requested@1',
      'core.tenant.status_change_rejected@1',
      'core.tenant.suspension_reviewed@1',
      'compliance.enrollment.denied@1',
      'security.incident.affected_tenants_queried@1',
      'finance.webhook.refused@1',
      'core.file.reviewer_download_issued@1',
      'admissions.lead_daily_cap.changed@1',
      'admissions.lead.create_refused@1',
    ]);
  });

  it.each(AUDIT_DETAIL_SCHEMAS.map((schema) => [schema.action, schema] as const))(
    'keeps the %s schema inside the supported subset',
    (_action, schema) => {
      const sample = Object.fromEntries(
        Object.entries(schema.jsonSchema.properties).map(([key, rule]) => [
          key,
          'enum' in rule
            ? rule.enum[0]!
            : rule.type === 'integer'
              ? 1
              : rule.type === 'boolean'
                ? true
                : '01900000-0000-7000-8000-0000000000d1',
        ]),
      );

      expect(() => validatePlainDetails(schema, sample)).not.toThrow();
    },
  );
});
