// Plain (unencrypted) audit `details` (database design D12, threat model
// AUD-5). Only an (action, schema_version) pair registered in
// `audit.detail_schemas` may carry plain details, and every key must hold an
// ID, a code or a public / internal value. The writer validates here, before
// the insert, against this code registry; the database trigger checks the
// keys and value shapes again; the sealer re-validates. The registry must
// equal the migration rows (an integration test compares them).
//
// The schema language is a small, closed subset of JSON Schema, so a
// reviewer can read every rule at a glance. Any other keyword fails closed.

export type DetailScalar = string | number | boolean | null;
export type PlainDetails = Readonly<Record<string, DetailScalar>>;

export type DetailProperty =
  | { readonly type: 'string'; readonly format: 'uuid' }
  | { readonly type: 'string'; readonly format: 'code' }
  | { readonly type: 'integer' }
  | { readonly type: 'boolean' }
  | { readonly enum: readonly string[] };

export interface DetailJsonSchema {
  readonly type: 'object';
  readonly additionalProperties: false;
  readonly required?: readonly string[];
  readonly properties: Readonly<Record<string, DetailProperty>>;
}

export interface AuditDetailSchema {
  readonly action: string;
  readonly schemaVersion: number;
  readonly allowedKeys: readonly string[];
  readonly jsonSchema: DetailJsonSchema;
}

/** Every tenant status, in the order the lifecycle migration lists them (data model 2.2). */
const TENANT_STATUS_CODES = [
  'prospect',
  'applicant',
  'due_diligence',
  'approved',
  'contracted',
  'onboarding',
  'active',
  'suspended',
  'expired',
  'terminated',
  'exited',
] as const;

/** The details of a franchise lifecycle change: its id and the two statuses (task 15). */
function statusChangeSchema(action: string): AuditDetailSchema {
  return {
    action,
    schemaVersion: 1,
    allowedKeys: ['change_id', 'from_status', 'to_status'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['change_id', 'from_status', 'to_status'],
      properties: {
        change_id: { type: 'string', format: 'uuid' },
        from_status: { enum: TENANT_STATUS_CODES },
        to_status: { enum: TENANT_STATUS_CODES },
      },
    },
  };
}

/**
 * Registered detail schemas, one per (action, schemaVersion). Add an entry
 * only together with the reviewed migration that inserts the same row into
 * audit.detail_schemas (an integration test compares them).
 */
export const AUDIT_DETAIL_SCHEMAS: readonly AuditDetailSchema[] = [
  // db/migrations/core/20261218000700_tenant_tree_audit.pre.sql
  {
    action: 'core.tenant.created',
    schemaVersion: 1,
    allowedKeys: ['parent_tenant_id', 'tenant_type'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['parent_tenant_id', 'tenant_type'],
      properties: {
        parent_tenant_id: { type: 'string', format: 'uuid' },
        tenant_type: { enum: ['region', 'country', 'master_franchise', 'franchise', 'centre'] },
      },
    },
  },
  {
    action: 'core.tenant.reparented',
    schemaVersion: 1,
    allowedKeys: ['new_parent_tenant_id', 'old_parent_tenant_id'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['new_parent_tenant_id', 'old_parent_tenant_id'],
      properties: {
        new_parent_tenant_id: { type: 'string', format: 'uuid' },
        old_parent_tenant_id: { type: 'string', format: 'uuid' },
      },
    },
  },
  // db/migrations/core/20261219002100_authz_audit_details.pre.sql (task 13)
  {
    action: 'core.authz.denied',
    schemaVersion: 1,
    allowedKeys: ['permission', 'reason'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['permission', 'reason'],
      properties: {
        permission: { type: 'string', format: 'code' },
        reason: {
          enum: [
            'no_rule',
            'wrong_principal',
            'invalid_object',
            'not_permitted',
            'no_global_scope',
            'service_not_permitted',
          ],
        },
      },
    },
  },
  {
    action: 'core.global_scope.used',
    schemaVersion: 1,
    allowedKeys: ['permission'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['permission'],
      properties: {
        permission: { type: 'string', format: 'code' },
      },
    },
  },
  // db/migrations/core/20261221150000_tenant_lifecycle.pre.sql (Milestone 1 task 15)
  statusChangeSchema('core.tenant.status_changed'),
  statusChangeSchema('core.tenant.status_change_requested'),
  {
    action: 'core.tenant.status_change_rejected',
    schemaVersion: 1,
    allowedKeys: ['change_id'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['change_id'],
      properties: { change_id: { type: 'string', format: 'uuid' } },
    },
  },
  {
    action: 'core.tenant.suspension_reviewed',
    schemaVersion: 1,
    allowedKeys: ['change_id', 'outcome'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['change_id', 'outcome'],
      properties: {
        change_id: { type: 'string', format: 'uuid' },
        outcome: { enum: ['upheld', 'overturned'] },
      },
    },
  },
  // db/migrations/compliance/20261222100000_enrollment_gate.pre.sql (Milestone 1 task 16)
  {
    action: 'compliance.enrollment.denied',
    schemaVersion: 1,
    allowedKeys: ['activity', 'delivery_mode', 'location_type', 'program_version_id'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['activity', 'delivery_mode', 'location_type', 'program_version_id'],
      properties: {
        activity: { enum: ['recruit', 'enrol'] },
        delivery_mode: { enum: ['online', 'support_centre', 'hybrid'] },
        location_type: { enum: ['online', 'country', 'territory', 'centre'] },
        program_version_id: { type: 'string', format: 'uuid' },
      },
    },
  },
  // db/migrations/audit/20261222104800_incident_query_details.pre.sql (Milestone 1 task 48)
  {
    action: 'security.incident.affected_tenants_queried',
    schemaVersion: 1,
    allowedKeys: [
      'action_prefix',
      'actor_id',
      'actor_session_id',
      'after_tenant_id',
      'correlation_id',
      'event_count',
      'request_id',
      'role_grant_id',
      'subject_person_id',
      'target_id',
      'tenant_count',
      'window_from',
      'window_to',
    ],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event_count', 'tenant_count', 'window_from', 'window_to'],
      properties: {
        action_prefix: { type: 'string', format: 'code' },
        actor_id: { type: 'string', format: 'uuid' },
        actor_session_id: { type: 'string', format: 'code' },
        after_tenant_id: { type: 'string', format: 'uuid' },
        correlation_id: { type: 'string', format: 'uuid' },
        event_count: { type: 'integer' },
        request_id: { type: 'string', format: 'uuid' },
        role_grant_id: { type: 'string', format: 'uuid' },
        subject_person_id: { type: 'string', format: 'uuid' },
        target_id: { type: 'string', format: 'uuid' },
        tenant_count: { type: 'integer' },
        window_from: { type: 'string', format: 'code' },
        window_to: { type: 'string', format: 'code' },
      },
    },
  },
  // db/migrations/audit/20261222190300_webhook_refusal_details.pre.sql (Milestone 1 task 31)
  {
    action: 'finance.webhook.refused',
    schemaVersion: 1,
    allowedKeys: ['count', 'provider', 'reason', 'window_start'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['count', 'provider', 'reason', 'window_start'],
      properties: {
        count: { type: 'integer' },
        provider: { type: 'string', format: 'code' },
        reason: {
          enum: [
            'signature_missing',
            'signature_invalid',
            'timestamp_out_of_range',
            'payload_invalid',
            'account_unknown',
            'rate_limited',
          ],
        },
        window_start: { type: 'string', format: 'code' },
      },
    },
  },
  // db/migrations/audit/20261231500000_reviewer_download_details.pre.sql (Milestone 1 task 6b)
  {
    action: 'core.file.reviewer_download_issued',
    schemaVersion: 1,
    allowedKeys: ['case_id', 'case_type', 'purpose'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['case_id', 'case_type', 'purpose'],
      properties: {
        case_id: { type: 'string', format: 'uuid' },
        case_type: {
          enum: [
            'franchise.application',
            'franchise.agreement_version',
            'franchise.teach_out_plan',
            'franchise.funding_check',
            'franchise.activation',
          ],
        },
        purpose: { type: 'string', format: 'code' },
      },
    },
  },
  // db/migrations/audit/20261229200200_lead_cap_details.pre.sql (Milestone 1 task 23b)
  {
    action: 'admissions.lead_daily_cap.changed',
    schemaVersion: 1,
    allowedKeys: ['daily_cap', 'previous_cap', 'version'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['daily_cap', 'previous_cap', 'version'],
      properties: {
        daily_cap: { type: 'integer' },
        previous_cap: { type: 'integer' },
        version: { type: 'integer' },
      },
    },
  },
  {
    action: 'admissions.lead.create_refused',
    schemaVersion: 1,
    allowedKeys: ['daily_cap', 'lead_count'],
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['daily_cap', 'lead_count'],
      properties: {
        daily_cap: { type: 'integer' },
        lead_count: { type: 'integer' },
      },
    },
  },
];

/** Fixed error codes: messages never echo a key or a value (threat model AUD-5). */
export type DetailSchemaErrorCode =
  | 'audit.details_unregistered'
  | 'audit.details_not_object'
  | 'audit.details_key_not_registered'
  | 'audit.details_value_invalid'
  | 'audit.details_required_missing'
  | 'audit.details_schema_unsupported'
  | 'audit.details_schema_keys_mismatch';

export class DetailSchemaError extends Error {
  override readonly name = 'DetailSchemaError';

  constructor(readonly code: DetailSchemaErrorCode) {
    super(code);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A code: no spaces, no `@`; the same pattern the database trigger enforces. */
const CODE = /^[A-Za-z0-9_.:+/-]{0,128}$/;
const PROPERTY_KEYS = new Set(['type', 'format', 'enum']);

function checkProperty(rule: DetailProperty, value: DetailScalar): void {
  const keywords = Object.keys(rule);
  if (keywords.some((keyword) => !PROPERTY_KEYS.has(keyword))) {
    throw new DetailSchemaError('audit.details_schema_unsupported');
  }
  // The argument documents the rule for readers; it never reaches the message.
  const fail = (rule: string): never => {
    void rule;
    throw new DetailSchemaError('audit.details_value_invalid');
  };
  if ('enum' in rule) {
    if (typeof value !== 'string' || !rule.enum.includes(value)) fail('one of the listed codes');
    return;
  }
  switch (rule.type) {
    case 'string':
      if (typeof value !== 'string') fail('a string');
      if (rule.format === 'uuid' && !UUID.test(value as string)) fail('a lower-case UUID');
      if (rule.format === 'code' && !CODE.test(value as string)) fail('a code');
      if (rule.format !== 'uuid' && rule.format !== 'code') {
        throw new DetailSchemaError('audit.details_schema_unsupported');
      }
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail('an integer');
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('a boolean');
      return;
    default:
      throw new DetailSchemaError('audit.details_schema_unsupported');
  }
}

/** Throws DetailSchemaError unless `values` matches the registered schema exactly. */
export function validatePlainDetails(schema: AuditDetailSchema, values: PlainDetails): void {
  const { jsonSchema } = schema;
  if (jsonSchema.type !== 'object' || jsonSchema.additionalProperties !== false) {
    throw new DetailSchemaError('audit.details_schema_unsupported');
  }
  const properties = Object.keys(jsonSchema.properties).sort();
  if (properties.join(',') !== [...schema.allowedKeys].sort().join(',')) {
    throw new DetailSchemaError('audit.details_schema_keys_mismatch');
  }
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw new DetailSchemaError('audit.details_not_object');
  }
  for (const key of jsonSchema.required ?? []) {
    if (!(key in values)) throw new DetailSchemaError('audit.details_required_missing');
  }
  for (const [key, value] of Object.entries(values)) {
    const rule = jsonSchema.properties[key];
    if (rule === undefined) throw new DetailSchemaError('audit.details_key_not_registered');
    if (value === null) continue;
    if (typeof value === 'object') throw new DetailSchemaError('audit.details_value_invalid');
    checkProperty(rule, value);
  }
}
