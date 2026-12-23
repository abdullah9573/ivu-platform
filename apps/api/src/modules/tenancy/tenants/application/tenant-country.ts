import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// What other modules read about a tenant's country (ADR-009: only through
// the tenancy index). Milestone 1 task 23: admissions picks the privacy
// notice for the franchise's country.

/**
 * The tenant's country code (ISO 3166-1 alpha-2), or null when it has none
 * or is not visible. Reads only `core`: call it in a transaction that touches
 * no other module (D9).
 */
export async function readTenantCountry(
  tx: ContextTransaction,
  tenantId: string,
): Promise<string | null> {
  const result = await tx.execute<{ country_code: string | null }>(
    sql`SELECT t.country_code FROM core.tenants t WHERE t.id = ${tenantId}::uuid`,
  );
  return result.rows[0]?.country_code ?? null;
}

/**
 * The tenant's lifecycle status, or null when it is not visible in the
 * transaction's scope (Milestone 1 task 21: onboarding steps run only in
 * the statuses that allow them). Reads only `core`: call it in a
 * transaction that touches no other module (D9).
 */
export async function readTenantStatus(
  tx: ContextTransaction,
  tenantId: string,
): Promise<string | null> {
  const result = await tx.execute<{ status: string }>(
    sql`SELECT t.status FROM core.tenants t WHERE t.id = ${tenantId}::uuid`,
  );
  return result.rows[0]?.status ?? null;
}

/**
 * Who asked for the tenant's pending two-person change to `toStatus`, or
 * null when none is pending or visible (at most one change is pending per
 * tenant). Milestone
 * 1 task 6b: the requester of an activation never reads its evidence as a
 * reviewer. Reads only `core`: call it in a transaction that touches no
 * other module (D9).
 */
export async function readPendingChangeRequester(
  tx: ContextTransaction,
  tenantId: string,
  toStatus: string,
): Promise<string | null> {
  const result = await tx.execute<{ requested_by: string }>(
    sql`SELECT c.requested_by::text AS requested_by FROM core.tenant_status_changes c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.state = 'pending'
           AND c.to_status = ${toStatus}`,
  );
  return result.rows[0]?.requested_by ?? null;
}
