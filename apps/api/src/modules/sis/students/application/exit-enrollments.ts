import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Which accepted applications already became a program enrollment
// (Milestone 2 task 10; migration 20270126000060), for a franchise's exit:
// admissions moves an accepted application to HQ only while it still waits
// for its enrollment. In a sis transaction of its own (D9); ids only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The given application ids that have a program enrollment (HQ callers
 * only; at most 5000 ids). `context` is the exit operator's HQ context.
 */
export async function enrolledApplicationIds(
  db: Database,
  context: TransactionContext,
  applicationIds: readonly string[],
): Promise<Set<string>> {
  const ids = applicationIds.filter((id) => UUID.test(id));
  if (ids.length === 0) return new Set();
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT e.id::text AS id
            FROM sis.enrolled_application_ids(${`{${ids.join(',')}}`}::uuid[]) e(id)`,
    );
    return new Set(result.rows.map((row) => row.id));
  });
}
