import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The domains of an exited franchise stop working (Milestone 1 task 52;
// SRS TEN-09 "revoke ... domains"; migration 20261230800200). The tenancy
// offboarding calls this in a franchise transaction of its own (D9) with
// the franchise and its centres it read from core; the guard trigger
// (franchise.check_tenant_domain()) lets only the offboarding caller
// revoke, and only pending or verified domains of an exited franchise.

/**
 * Revokes every domain of the given tenants that is not revoked; returns
 * how many of their domains are revoked now (the final state, for the
 * evidence: a retry after a lost stamp still counts them all).
 */
export async function revokeOffboardedDomains(
  db: Database,
  context: TransactionContext,
  tenantIds: readonly string[],
): Promise<number> {
  if (tenantIds.length === 0) return 0;
  return withTransactionContext(db, context, async (tx) => {
    await tx.execute(
      sql`UPDATE franchise.tenant_domains d
             SET status = 'revoked', revoked_by = ${context.personId}::uuid,
                 revoked_at = pg_catalog.now(), row_version = d.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE d.tenant_id = ANY (${`{${tenantIds.join(',')}}`}::uuid[])
             AND d.status <> 'revoked'
          RETURNING d.id`,
    );
    const revoked = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::integer AS n FROM franchise.tenant_domains d
           WHERE d.tenant_id = ANY (${`{${tenantIds.join(',')}}`}::uuid[])
             AND d.status = 'revoked'`,
    );
    return revoked.rows[0]?.n ?? 0;
  });
}
