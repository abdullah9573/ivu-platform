import { UUID_PATTERN } from '../shared/uuidv7.js';

// The ONE place in the gateway that sets the per-transaction tenant context
// (database design D21, threat model PG-3; the same rules as the API's
// platform/db/context/transaction-context.ts). `SET LOCAL` cannot take bind
// parameters, so every value is checked against the strict UUID pattern
// first and nothing is sent when one fails. Every setting is always
// written, so nothing from an earlier transaction can carry over; scope_all
// is always off (only app_api_hq may have it, D3). ESLint bans these
// statements anywhere else in apps/ai-gateway/src.

/** The scope one run row is written in: its tenant and its acting person. */
export interface RunContext {
  readonly tenantId: string;
  readonly personId: string | null;
}

/** Thrown when a context value is invalid; names the field, never the value. */
export class RunContextError extends Error {
  override readonly name = 'RunContextError';
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RunContextError(`${field} must be a lower-case UUID`);
  }
  return value;
}

/** The statement that sets the transaction-local context of one run. */
export function buildRunContextSql(context: RunContext): string {
  const tenant = requireUuid(context.tenantId, 'tenantId');
  const person = context.personId === null ? '' : requireUuid(context.personId, 'personId');
  return (
    `SET LOCAL app.tenant_ids = '{${tenant}}'; ` +
    `SET LOCAL app.person_id = '${person}'; ` +
    `SET LOCAL app.service_principal_id = ''; ` +
    `SET LOCAL app.scope_all = 'off'`
  );
}
