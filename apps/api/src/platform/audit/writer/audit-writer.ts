import { bytea, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { ContextTransaction } from '../../db/index.js';
import { canonicalJsonBytes } from '../chain/canonical-json.js';
import {
  CONTEXT_KEY_ID,
  DETAILS_KEY_ID,
  isEnvelope,
  type Ciphertext,
} from '../encryption/envelope.js';
import {
  AUDIT_DETAIL_SCHEMAS,
  DetailSchemaError,
  validatePlainDetails,
  type AuditDetailSchema,
  type PlainDetails,
} from './detail-schemas.js';

// Stage 1 of the audit seal (database design D12): one plain INSERT into
// audit.events inside the caller's business transaction. It is the only
// cross-schema write the D9 guard allows, holds no lock and computes no hash.
//
// The Drizzle table below lists only the columns a writer may set. Drizzle
// names every declared column in the INSERT (omitted ones as DEFAULT), and
// app roles have no INSERT right on id, writer_xid or recorded_at, so those
// three are not declared here: their database defaults always apply.
//
// No raw personal data (threat model AUD-5): text fields take codes, IDs are
// UUIDs, source IP and user agent arrive only as ciphertext from the key
// store (AuditKeyStore), and details are either a registered plain schema of IDs
// and codes or ciphertext under the subject's person key.

const audit = pgSchema('audit');

/** Insert-only view of audit.events. Never add id, writer_xid or recorded_at. */
export const auditEventsInsert = audit.table('events', {
  tenantId: uuid('tenant_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  schemaVersion: integer('schema_version'),
  category: text('category').notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  reasonCode: text('reason_code'),
  severity: text('severity'),
  actorType: text('actor_type').notNull(),
  actorId: uuid('actor_id'),
  actorSessionId: text('actor_session_id'),
  authMethod: text('auth_method'),
  mfaLevel: text('mfa_level'),
  roleGrantId: uuid('role_grant_id'),
  onBehalfOfActorId: uuid('on_behalf_of_actor_id'),
  agentConfigVersionId: uuid('agent_config_version_id'),
  agentRunId: uuid('agent_run_id'),
  targetType: text('target_type'),
  targetId: uuid('target_id'),
  targetTenantId: uuid('target_tenant_id'),
  actingScopeTenantId: uuid('acting_scope_tenant_id'),
  requestId: uuid('request_id'),
  correlationId: uuid('correlation_id'),
  route: text('route'),
  contextKeyId: text('context_key_id'),
  srcIpEnc: bytea('src_ip_enc'),
  userAgentEnc: bytea('user_agent_enc'),
  subjectPersonId: uuid('subject_person_id'),
  detailsDekId: text('details_dek_id'),
  details: bytea('details'),
});

/** The columns an app role may insert (column grants, data model 2.19.6). */
export const AUDIT_EVENT_INSERT_COLUMNS: readonly string[] = Object.values(auditEventsInsert)
  .filter(
    (value): value is { name: string } =>
      typeof value === 'object' && value !== null && 'name' in value,
  )
  .map((column) => column.name);

export type AuditCategory =
  | 'authentication'
  | 'authorization'
  | 'account_change'
  | 'api_activity'
  | 'data_access'
  | 'admin'
  | 'ai_decision'
  | 'finance'
  | 'academic';

export type AuditDetails =
  | { readonly kind: 'plain'; readonly schemaVersion: number; readonly values: PlainDetails }
  | {
      readonly kind: 'encrypted';
      readonly schemaVersion: number;
      /** Encrypted under the subject's person key, so erasure shreds it (D14). */
      readonly ciphertext: Ciphertext;
    };

export interface AuditEventInput {
  /** The stream: the tenant that owns the event (HQ is a tenant). */
  readonly tenantId: string;
  readonly occurredAt: Date;
  readonly category: AuditCategory;
  /** `<module>.<entity>.<verb>`, lower case, for example `core.tenant.created`. */
  readonly action: string;
  readonly outcome: 'success' | 'failure' | 'denied';
  readonly reasonCode?: string;
  readonly severity?: 'info' | 'low' | 'medium' | 'high' | 'critical';
  readonly actor: {
    readonly type: 'person' | 'service' | 'agent' | 'system';
    /** Required except for `system`. */
    readonly id: string | null;
    readonly sessionId?: string;
    readonly authMethod?: string;
    readonly mfaLevel?: string;
    readonly roleGrantId?: string;
    readonly onBehalfOfActorId?: string;
    readonly agentConfigVersionId?: string;
    readonly agentRunId?: string;
  };
  readonly target?: {
    readonly type: string;
    readonly id?: string;
    readonly tenantId?: string;
  };
  readonly actingScopeTenantId?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
  /** The route template (`/v1/tenants/:id`), never the URL with values. */
  readonly route?: string;
  /** Source IP and user agent, encrypted by the key store under the monthly `ctx:` key. */
  readonly sourceContext?: {
    readonly sourceIp?: Ciphertext;
    readonly userAgent?: Ciphertext;
  };
  readonly subjectPersonId?: string;
  readonly details?: AuditDetails;
}

/** Fixed error codes; messages never echo event content. */
export type AuditEventErrorCode =
  | 'audit.actor_id_required'
  | 'audit.occurred_at_range'
  | 'audit.details_key_invalid'
  | 'audit.context_key_invalid'
  | 'audit.envelope_invalid';

export class AuditEventError extends Error {
  override readonly name = 'AuditEventError';

  constructor(readonly code: AuditEventErrorCode) {
    super(code);
  }
}

/** The range the database accepts for occurred_at (CHECK events_occurred_at_range). */
const MIN_OCCURRED_AT = Date.UTC(2000, 0, 1);
const MAX_OCCURRED_AT = Date.UTC(2200, 0, 1);

export interface AuditWriterOptions {
  /** Registered plain-detail schemas; defaults to AUDIT_DETAIL_SCHEMAS. */
  readonly detailSchemas?: readonly AuditDetailSchema[];
}

type InsertRow = typeof auditEventsInsert.$inferInsert;

/** The checked details of an event: plain ones against their registered schema. */
function checkedDetails(
  input: AuditEventInput,
  options: AuditWriterOptions,
): { schemaVersion: number; details: Buffer | null; detailsDekId: string | null } {
  let schemaVersion = 1;
  let details: Buffer | null = null;
  let detailsDekId: string | null = null;
  if (input.details?.kind === 'plain') {
    schemaVersion = input.details.schemaVersion;
    const schema = (options.detailSchemas ?? AUDIT_DETAIL_SCHEMAS).find(
      (item) => item.action === input.action && item.schemaVersion === schemaVersion,
    );
    if (schema === undefined) throw new DetailSchemaError('audit.details_unregistered');
    validatePlainDetails(schema, input.details.values);
    details = canonicalJsonBytes(input.details.values);
  } else if (input.details?.kind === 'encrypted') {
    schemaVersion = input.details.schemaVersion;
    const { ciphertext } = input.details;
    if (!DETAILS_KEY_ID.test(ciphertext.keyId))
      throw new AuditEventError('audit.details_key_invalid');
    if (!isEnvelope(ciphertext.bytes)) throw new AuditEventError('audit.envelope_invalid');
    details = Buffer.from(ciphertext.bytes);
    detailsDekId = ciphertext.keyId;
  }
  return { schemaVersion, details, detailsDekId };
}

/** The one key id of the encrypted source context (both parts under the same key), or null. */
function checkedContextKeyId(source: AuditEventInput['sourceContext']): string | null {
  const contextParts = [source?.sourceIp, source?.userAgent].filter(
    (part): part is Ciphertext => part !== undefined,
  );
  const contextKeyId = contextParts[0]?.keyId ?? null;
  for (const part of contextParts) {
    if (!CONTEXT_KEY_ID.test(part.keyId) || part.keyId !== contextKeyId) {
      throw new AuditEventError('audit.context_key_invalid');
    }
    if (!isEnvelope(part.bytes)) throw new AuditEventError('audit.envelope_invalid');
  }
  return contextKeyId;
}

/** Builds the row; throws before anything is sent when details break a rule. */
export function auditEventRow(input: AuditEventInput, options: AuditWriterOptions = {}): InsertRow {
  if (input.actor.type !== 'system' && input.actor.id === null) {
    throw new AuditEventError('audit.actor_id_required');
  }
  const occurredAt = input.occurredAt.getTime();
  if (
    !Number.isFinite(occurredAt) ||
    occurredAt < MIN_OCCURRED_AT ||
    occurredAt > MAX_OCCURRED_AT
  ) {
    throw new AuditEventError('audit.occurred_at_range');
  }
  const { schemaVersion, details, detailsDekId } = checkedDetails(input, options);
  const source = input.sourceContext;
  const contextKeyId = checkedContextKeyId(source);
  return {
    tenantId: input.tenantId,
    occurredAt: input.occurredAt,
    schemaVersion,
    category: input.category,
    action: input.action,
    outcome: input.outcome,
    reasonCode: input.reasonCode ?? null,
    severity: input.severity ?? 'info',
    actorType: input.actor.type,
    actorId: input.actor.id,
    actorSessionId: input.actor.sessionId ?? null,
    authMethod: input.actor.authMethod ?? null,
    mfaLevel: input.actor.mfaLevel ?? null,
    roleGrantId: input.actor.roleGrantId ?? null,
    onBehalfOfActorId: input.actor.onBehalfOfActorId ?? null,
    agentConfigVersionId: input.actor.agentConfigVersionId ?? null,
    agentRunId: input.actor.agentRunId ?? null,
    targetType: input.target?.type ?? null,
    targetId: input.target?.id ?? null,
    targetTenantId: input.target?.tenantId ?? null,
    actingScopeTenantId: input.actingScopeTenantId ?? null,
    requestId: input.requestId ?? null,
    correlationId: input.correlationId ?? null,
    route: input.route ?? null,
    contextKeyId,
    srcIpEnc: source?.sourceIp === undefined ? null : Buffer.from(source.sourceIp.bytes),
    userAgentEnc: source?.userAgent === undefined ? null : Buffer.from(source.userAgent.bytes),
    subjectPersonId: input.subjectPersonId ?? null,
    detailsDekId,
    details,
  };
}

/**
 * Writes one audit event inside the caller's transaction (the one that sets
 * the tenant context with withTransactionContext). A plain INSERT without
 * RETURNING, so the cross-module guard lets it through (D9).
 */
export async function writeAuditEvent(
  tx: ContextTransaction,
  input: AuditEventInput,
  options: AuditWriterOptions = {},
): Promise<void> {
  await tx.insert(auditEventsInsert).values(auditEventRow(input, options));
}
