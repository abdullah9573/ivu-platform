import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Legal holds and the offboarding deletion (Milestone 1 task 52; SEC-08;
// migration 20261230600400): nothing of a tenant under an active legal
// hold is deleted. The check takes the holds lock (advisory key 24) in a
// privacy transaction of its own (D9), and the deletion runs inside that
// same transaction, after the answer and before the lock is released, so
// a hold placed meanwhile waits for it and is never missed (task 46 rule).

/**
 * Runs `destroy` only when none of the tenants is under an active legal
 * hold, holding the holds lock throughout; returns whether a hold stopped it.
 */
export async function unlessTenantsOnHold(
  db: Database,
  context: TransactionContext,
  tenantIds: readonly string[],
  destroy: () => Promise<void>,
): Promise<{ readonly held: boolean }> {
  return withTransactionContext(db, context, async (tx) => {
    for (const tenantId of tenantIds) {
      const result = await tx.execute<{ held: boolean }>(
        sql`SELECT privacy.tenant_on_hold(${tenantId}::uuid) AS held`,
      );
      if (result.rows[0]?.held === true) return { held: true };
    }
    await destroy();
    return { held: false };
  });
}
