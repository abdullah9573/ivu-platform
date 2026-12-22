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
