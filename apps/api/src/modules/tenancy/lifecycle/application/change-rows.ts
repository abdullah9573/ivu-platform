import type { TenantStatusChange } from '@ivu/contracts';
import { sql } from 'drizzle-orm';

// One row of core.tenant_status_changes as the lifecycle reads return it
// (Milestone 1 task 15), shared by the single-change read and the list of
// pending changes. Times come as epoch milliseconds, so the result does not
// depend on how the driver parses timestamptz. The free-text reason is never
// selected: it is confidential and stays on the row.

/** The columns a change read selects (as `c`). */
export interface ChangeRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  from_status: TenantStatusChange['fromStatus'];
  to_status: TenantStatusChange['toStatus'];
  approval: TenantStatusChange['approval'];
  state: TenantStatusChange['state'];
  reason_code: string;
  requested_by: string;
  requested_at_ms: number;
  expires_at_ms: number | null;
  decided_by: string | null;
  decided_at_ms: number | null;
  applied_at_ms: number | null;
  review_state: TenantStatusChange['reviewState'];
  reviewed_by: string | null;
  reviewed_at_ms: number | null;
}

/**
 * The selected columns. A pending request past its end reads as lapsed
 * before anyone touches it again (review nit); the database marks it on the
 * next change.
 */
export const CHANGE_COLUMNS = sql`c.id::text, c.tenant_id::text, c.from_status, c.to_status, c.approval,
               CASE WHEN c.state = 'pending' AND c.expires_at <= pg_catalog.clock_timestamp()
                    THEN 'expired' ELSE c.state END AS state,
               c.reason_code, c.requested_by::text,
               (extract(epoch FROM c.requested_at) * 1000)::float8 AS requested_at_ms,
               (extract(epoch FROM c.expires_at) * 1000)::float8 AS expires_at_ms,
               c.decided_by::text,
               (extract(epoch FROM c.decided_at) * 1000)::float8 AS decided_at_ms,
               (extract(epoch FROM c.applied_at) * 1000)::float8 AS applied_at_ms,
               c.review_state, c.reviewed_by::text,
               (extract(epoch FROM c.reviewed_at) * 1000)::float8 AS reviewed_at_ms`;

function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

/** A row as the contract shows it. */
export function changeView(row: ChangeRow): TenantStatusChange {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    approval: row.approval,
    state: row.state,
    reasonCode: row.reason_code,
    requestedBy: row.requested_by,
    requestedAt: new Date(row.requested_at_ms).toISOString(),
    expiresAt: isoOrNull(row.expires_at_ms),
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at_ms),
    appliedAt: isoOrNull(row.applied_at_ms),
    reviewState: row.review_state,
    reviewedBy: row.reviewed_by,
    reviewedAt: isoOrNull(row.reviewed_at_ms),
  };
}
