import { NotFoundException } from '@nestjs/common';
import type { PrivilegedRemoval } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  refusalsMapped,
  resourceIdOf,
  staffContext,
  staffWrite,
  type StaffCaller,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';

// Two-person removal of HQ privileged holders behind the staff routes
// (Milestone 1 task 4; decision log 2026-12-19, owner decision "removing HQ
// privileged holders"; OPS-05, SEC-02; threat model IDN-4, IDN-10, TOP-5).
// Every rule lives in the database (migration 20261221040000): who may ask
// (`core.person.offboard` on HQ), who is a target (a current HQ privileged
// grant), who may decide (privacy_officer or security_auditor, never the
// requester or the target, no role conflict), the 24-hour expiry and what
// approval does, plus the limits against one requester locking every
// approver out. The routes add the step-ups (@RequireStepUp: a second factor
// to ask, a security key or passkey to decide) and the idempotency key. The
// writes run in the
// caller's own scope on app_api; the tenant is always HQ, fixed on the
// server. The sign-out job and the alert emails start from the outbox events
// the database writes in the same transaction.

interface RemovalRow extends Record<string, unknown> {
  id_out: string;
  person_id_out: string;
  requested_by_out: string;
  reason_code_out: string;
  status_out: PrivilegedRemoval['status'];
  created_at_ms: number;
  expires_at_ms: number;
  decided_by_out: string | null;
  decided_at_ms: number | null;
  decision_reason_out: PrivilegedRemoval['decisionReason'];
  suspension_needs_confirmation_out: boolean;
  suspension_confirmed_by_out: string | null;
  suspension_confirmed_at_ms: number | null;
}

function toRemoval(row: RemovalRow): PrivilegedRemoval {
  return {
    id: row.id_out,
    personId: row.person_id_out,
    requestedBy: row.requested_by_out,
    reasonCode: row.reason_code_out,
    status: row.status_out,
    createdAt: iso(row.created_at_ms),
    expiresAt: iso(row.expires_at_ms),
    decidedBy: row.decided_by_out,
    decidedAt: isoOrNull(row.decided_at_ms),
    decisionReason: row.decision_reason_out,
    suspensionNeedsConfirmation: row.suspension_needs_confirmation_out,
    suspensionConfirmedBy: row.suspension_confirmed_by_out,
    suspensionConfirmedAt: isoOrNull(row.suspension_confirmed_at_ms),
  };
}

/** Reads removal requests through the definer view (it checks the caller's HQ permission). */
async function readRemovals(
  tx: ContextTransaction,
  filter: { readonly requestId?: string; readonly afterId?: string; readonly limit: number },
): Promise<PrivilegedRemoval[]> {
  const result = await tx.execute<RemovalRow>(
    sql`SELECT v.id_out::text, v.person_id_out::text, v.requested_by_out::text, v.reason_code_out,
               v.status_out,
               (extract(epoch FROM v.created_at_out) * 1000)::float8 AS created_at_ms,
               (extract(epoch FROM v.expires_at_out) * 1000)::float8 AS expires_at_ms,
               v.decided_by_out::text,
               (extract(epoch FROM v.decided_at_out) * 1000)::float8 AS decided_at_ms,
               v.decision_reason_out, v.suspension_needs_confirmation_out,
               v.suspension_confirmed_by_out::text,
               (extract(epoch FROM v.suspension_confirmed_at_out) * 1000)::float8
                 AS suspension_confirmed_at_ms
          FROM core.privileged_removal_requests_view(
                 ${filter.requestId ?? null}::uuid, ${filter.afterId ?? null}::uuid,
                 ${filter.limit}::integer) v`,
  );
  return result.rows.map(toRemoval);
}

async function reread(db: Database, caller: StaffCaller, requestId: string) {
  const [removal] = await refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readRemovals(tx, { requestId, limit: 1 }),
    ),
  );
  if (removal === undefined) throw new NotFoundException();
  return removal;
}

/** A created, decided or replayed removal request. */
export interface PrivilegedRemovalOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly removal: PrivilegedRemoval;
}

/**
 * Asks for the removal of an HQ privileged holder as the caller
 * (core.request_privileged_removal): the person is signed out at once and
 * every security auditor gets an alert.
 */
export async function requestPrivilegedRemoval(
  db: Database,
  request: StaffWriteRequest,
  body: { readonly personId: string; readonly reasonCode: string },
): Promise<PrivilegedRemovalOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'core.privileged_removal_request' },
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.request_privileged_removal(${body.personId}::uuid,
                                                   ${body.reasonCode})::text AS id`,
      );
      return { id: result.rows[0]!.id, value: undefined };
    },
  );
  return { outcome, removal: await reread(db, request.caller, resourceIdOf(outcome)) };
}

/**
 * Approves or refuses a removal request, or confirms the suspension of a
 * suspected takeover of an approver, as the caller; the database checks who may.
 */
export async function decidePrivilegedRemoval(
  db: Database,
  request: StaffWriteRequest,
  requestId: string,
  action: 'approve' | 'reject' | 'confirm-suspension',
): Promise<PrivilegedRemovalOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.privileged_removal_request' },
    async (tx) => {
      switch (action) {
        case 'approve':
          await tx.execute(sql`SELECT core.approve_privileged_removal(${requestId}::uuid)`);
          break;
        case 'reject':
          await tx.execute(sql`SELECT core.reject_privileged_removal(${requestId}::uuid)`);
          break;
        case 'confirm-suspension':
          await tx.execute(
            sql`SELECT core.confirm_privileged_removal_suspension(${requestId}::uuid)`,
          );
          break;
      }
      return { id: requestId, value: undefined };
    },
  );
  return { outcome, removal: await reread(db, request.caller, resourceIdOf(outcome)) };
}

/** One removal request, or 404. */
export function readPrivilegedRemoval(
  db: Database,
  caller: StaffCaller,
  requestId: string,
): Promise<PrivilegedRemoval> {
  return reread(db, caller, requestId);
}

/** Removal requests in id order (keyset pages, D19). */
export function listPrivilegedRemovals(
  db: Database,
  caller: StaffCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<PrivilegedRemoval[]> {
  return refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), (tx) =>
      readRemovals(tx, {
        limit: query.limit + 1,
        ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
      }),
    ),
  );
}
