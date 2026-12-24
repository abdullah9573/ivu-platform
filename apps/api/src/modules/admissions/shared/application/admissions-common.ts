import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';

// Small helpers shared by the admissions write paths (applications, offers,
// leads):
// timestamps in the API's ISO form, the audit route and the replay check.

/** A database timestamp as an ISO 8601 string. */
export function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

/** A nullable database timestamp as an ISO 8601 string, or null. */
export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

/** The route template of an idempotent request, for the audit column. */
export function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

/**
 * Whether this idempotency key was already used: a replay is answered from
 * it, without a second gate check.
 */
export async function isReplay(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
  idempotency: IdempotencyRequest,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM admissions.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${personId}::uuid
                            AND k.key = ${idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}
