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

/**
 * Whether the person is a current member of the tenant: an active
 * membership of any kind (staff, contractor or owner) that has started and
 * not ended. Reads
 * core.memberships under RLS in the transaction's tenant context; it reads
 * only `core` (D9). For the franchise's own renewal view (owner decision
 * 2026-12-25 on PR #140), which names only the franchise's own people.
 */
export async function isCurrentMember(
  tx: ContextTransaction,
  tenantId: string,
  personId: string,
): Promise<boolean> {
  const result = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM core.memberships m
                        WHERE m.tenant_id = ${tenantId}::uuid AND m.person_id = ${personId}::uuid
                          AND m.status = 'active' AND m.valid_from <= pg_catalog.now()
                          AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())) AS found`,
  );
  return result.rows[0]?.found === true;
}

/**
 * The ids of the tenant's current staff memberships (active, started and
 * not ended), for the onboarding checklist and staff checks (Milestone 1
 * task 21; FMS-07, OPS-05). Reads core.memberships under RLS in the
 * transaction's tenant context; a tenant outside the scope answers none. It
 * reads only `core`: call it in a transaction that touches no other module
 * (D9).
 */
export async function currentStaffMembershipIds(
  tx: ContextTransaction,
  tenantId: string,
): Promise<readonly string[]> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT m.id::text AS id FROM core.memberships m
         WHERE m.tenant_id = ${tenantId}::uuid AND m.status = 'active'
           AND m.valid_from <= pg_catalog.now()
           AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
         ORDER BY m.id
         LIMIT 10000`,
  );
  return result.rows.map((row) => row.id);
}

/**
 * Whether the membership of the tenant belongs to the person, whatever its
 * status (Milestone 1 task 21: nobody records a staff check of their own
 * membership). Reads core.memberships under RLS in the transaction's
 * context; it reads only `core`: call it in a transaction that touches no
 * other module (D9).
 */
export async function membershipBelongsTo(
  tx: ContextTransaction,
  tenantId: string,
  membershipId: string,
  personId: string,
): Promise<boolean> {
  const result = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM core.memberships m
                        WHERE m.tenant_id = ${tenantId}::uuid AND m.id = ${membershipId}::uuid
                          AND m.person_id = ${personId}::uuid) AS found`,
  );
  return result.rows[0]?.found === true;
}
