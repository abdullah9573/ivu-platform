import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// What other modules read about a tenant (ADR-009: only through
// the tenancy index). Milestone 1 task 23: admissions picks the privacy
// notice for the franchise's country; task 34: the franchise dashboard
// shows the tenant's name, status and time zone.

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

/** What the franchise dashboard shows about its tenant (Milestone 1 task 34). */
export interface TenantProfile {
  readonly name: string;
  readonly status: string;
  readonly timezone: string;
  readonly type: string;
}

/**
 * The tenant's name, status, time zone and type, or null when it is not
 * visible in the transaction's scope. Reads only `core`: call it in a
 * transaction that touches no other module (D9).
 */
export async function readTenantProfile(
  tx: ContextTransaction,
  tenantId: string,
): Promise<TenantProfile | null> {
  const result = await tx.execute<{ name: string; status: string; timezone: string; type: string }>(
    sql`SELECT t.name, t.status, t.timezone, t.type FROM core.tenants t
         WHERE t.id = ${tenantId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : { name: row.name, status: row.status, timezone: row.timezone, type: row.type };
}
