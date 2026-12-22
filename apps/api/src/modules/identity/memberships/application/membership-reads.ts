import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// What other modules read about a staff membership (ADR-009: only through
// the identity module's index). Milestone 1 task 23: admissions assigns a
// new lead to the counsellor who adds it, by their membership id.

/**
 * The caller's active staff membership in one tenant, or null. Reads
 * core.memberships under RLS in the transaction's tenant context, so a
 * tenant outside the scope answers null. It reads only `core`: call it in a
 * transaction that touches no other module (D9).
 */
export async function findActiveMembershipId(
  tx: ContextTransaction,
  tenantId: string,
  personId: string,
): Promise<string | null> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT m.id::text AS id FROM core.memberships m
         WHERE m.tenant_id = ${tenantId}::uuid AND m.person_id = ${personId}::uuid
           AND m.status = 'active'
         ORDER BY m.valid_from DESC
         LIMIT 1`,
  );
  return result.rows[0]?.id ?? null;
}
