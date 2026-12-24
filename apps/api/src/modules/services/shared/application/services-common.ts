import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Small helpers shared by the services paths (safeguarding, helpdesk):
// the correlation id for the definers' audit events, timestamps and the
// replay check on the module's own idempotency keys (D9).

/** The request's correlation id, or null, for the definers' audit events. */
export function correlation(): string | null {
  return getCorrelationId() ?? null;
}

/** A timestamp as an ISO 8601 string. */
export function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

/** A nullable timestamp as an ISO 8601 string, or null. */
export function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

/** True when the caller already used this key on this tenant: the request is a replay. */
export async function keyUsed(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
  key: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ used: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM services.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${personId}::uuid
                            AND k.key = ${key}) AS used`,
    );
    return result.rows[0]?.used === true;
  });
}
