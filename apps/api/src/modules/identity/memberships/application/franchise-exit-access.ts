import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Ending an ended franchise's access at exit (Milestone 1 task 51; SRS
// FMS-10 "revoke local access on termination", TEN-04, IDN-4; milestone
// Decisions 32; migration 20261230500100). Three core definers, each owned
// by the role that writes those rows and each checking again that the
// caller holds `franchise.exit.approve` (standard HQ grant) and that the
// franchise is terminated or expired: the memberships of the franchise and
// its centres end (staff person links closed, invitations revoked), their
// role grants are revoked, and the sessions of every former member who
// works for no other tenant end. Each runs in its own core-only transaction
// and is safe to repeat, so a call that fails half way is simply repeated.

/** What one call ended. */
export interface FranchiseAccessEnded {
  readonly membershipsEnded: number;
  readonly grantsRevoked: number;
  readonly sessionsEnded: number;
}

/** Ends every franchise person's access; counts what this call changed. */
export async function endFranchiseAccess(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<FranchiseAccessEnded> {
  const count = (statement: ReturnType<typeof sql>) =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ n: number }>(statement);
      return result.rows[0]?.n ?? 0;
    });
  const membershipsEnded = await count(
    sql`SELECT core.end_franchise_memberships(${tenantId}::uuid) AS n`,
  );
  const grantsRevoked = await count(
    sql`SELECT core.revoke_franchise_role_grants(${tenantId}::uuid) AS n`,
  );
  const sessionsEnded = await count(
    sql`SELECT core.revoke_franchise_tokens(${tenantId}::uuid) AS n`,
  );
  return { membershipsEnded, grantsRevoked, sessionsEnded };
}
