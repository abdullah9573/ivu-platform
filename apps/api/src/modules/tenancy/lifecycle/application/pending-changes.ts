import type {
  PendingLifecycleChange,
  PendingLifecycleChangeList,
  PendingLifecycleChangeQuery,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID, withTransactionContext, type Database } from '../../../../platform/index.js';
import { pendingLifecycleAction } from '../domain/tenant-lifecycle.js';
import { CHANGE_COLUMNS, changeView, type ChangeRow } from './change-rows.js';
import type { LifecycleCaller } from './tenant-lifecycle.js';

// The franchise lifecycle changes waiting for a second HQ person (Milestone 1
// task 15 follow-up 15b; SRS FMS-08; milestone Decisions 9 and 12), for the
// HQ approvals screen: two-person requests not yet decided (activation,
// reinstatement, termination, expiry, exit) and suspensions not yet
// reviewed. The route checks `core.tenant.read` on HQ; each change is then
// shown only to a caller who holds the change's own permission on HQ, the
// code its approve or review route needs (core.caller_holds_lifecycle_
// permission(), the database's own approval check), so a caller without a
// lifecycle code sees an empty list. The rows are read under the tenant
// wall in the caller's own scope (RLS on core.tenant_status_changes: HQ and
// the tenant in scope). `mayApprove` is false for the requester (four eyes);
// the approval functions decide again. Ids and codes only: the free-text
// reason stays on the row. Read-only, like the single-change reads, so no
// idempotency key and no audit event.

/** A pending change's rows, its action and whether the caller may decide it. */
function pendingView(row: ChangeRow, personId: string): PendingLifecycleChange | undefined {
  const action = pendingLifecycleAction(row.from_status, row.to_status);
  if (action === undefined) return undefined;
  return { ...changeView(row), action, mayApprove: row.requested_by !== personId };
}

/**
 * The pending lifecycle changes the caller may act on, oldest first, at most
 * `limit` (`hasMore` when there are more). Empty for a caller whose scope
 * holds no HQ.
 */
export async function listPendingLifecycleChanges(
  db: Database,
  caller: LifecycleCaller,
  query: PendingLifecycleChangeQuery,
): Promise<PendingLifecycleChangeList> {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) return { items: [], hasMore: false };
  const context = { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
  const result = await withTransactionContext(db, context, (tx) =>
    tx.execute<ChangeRow>(
      sql`SELECT ${CHANGE_COLUMNS}
            FROM core.tenant_status_changes c
           WHERE ((c.state = 'pending' AND c.expires_at > pg_catalog.clock_timestamp())
                  OR (c.approval = 'single_reviewed' AND c.state = 'applied'
                      AND c.review_state = 'pending'))
             AND core.caller_holds_lifecycle_permission(c.permission_code)
           ORDER BY c.requested_at, c.id
           LIMIT ${query.limit + 1}`,
    ),
  );
  const items = result.rows
    .slice(0, query.limit)
    .map((row) => pendingView(row, caller.personId))
    .filter((item): item is PendingLifecycleChange => item !== undefined);
  return { items, hasMore: result.rows.length > query.limit };
}
