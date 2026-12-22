import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  RejectTenantStatusChangeRequest,
  ReviewSuspensionRequest,
  TenantStatusChange,
  TenantStatusChangeRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { LifecycleActivity, LifecycleRefusalCode } from '../domain/tenant-lifecycle.js';

// The franchise lifecycle's application functions (Milestone 1 task 15;
// FMS-08; Decisions 9 and 12; data model 2.19.3). The rules are in the
// database (migration 20261221150000): core.set_tenant_status() and its
// approval functions check the transition, the reason code, the caller's
// HQ permission and the two-person rules, and write the status, the status
// history, the audit event and the outbox events in this transaction. These
// functions add what the database cannot: one run per idempotency key (SRS
// §19, D13) and fixed problem codes instead of database messages. The
// endpoints that call them come with task 21 (activate, suspend, reinstate,
// terminate), which also adds step-up and the route permission checks.
//
// The caller and their tenant scope come only from the guards (the verified
// principal and the server-loaded context, TEN-01). A franchise director
// acts in their own scope on the app_api writer; their HQ grant inherits
// down, so the franchise is in it.

/** The signed-in HQ staff member and their server-side scope. */
export interface LifecycleCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every lifecycle write needs from the request, all from the server side. */
export interface LifecycleWrite {
  readonly caller: LifecycleCaller;
  /** The franchise the route names. */
  readonly tenantId: string;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
}

/** A change made or replayed, re-read in the caller's scope. */
export interface LifecycleOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly change: TenantStatusChange;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Database refusals with their HTTP status; the code becomes `tenancy.<suffix>`. */
const REFUSALS: Readonly<Record<string, 403 | 404 | 409 | 422>> = {
  'core.permission_denied': 403,
  'core.tenant_change_same_person': 403,
  'core.tenant_review_same_person': 403,
  'core.tenant_out_of_scope': 404,
  'core.tenant_change_pending': 409,
  'core.tenant_change_not_pending': 409,
  'core.tenant_change_expired': 409,
  'core.tenant_change_stale': 409,
  'core.tenant_change_requester_inactive': 409,
  'core.tenant_review_not_pending': 409,
  'core.tenant_transition_invalid': 422,
  'core.tenant_not_lifecycle': 422,
  'core.reason_invalid': 422,
  'core.review_outcome_invalid': 422,
};

function databaseFailure(error: unknown): { code: string; prefix: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const prefix = /^(core\.[a-z_]+):/.exec(current.message)?.[1];
      return { code, prefix };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a refusal of the lifecycle functions into a fixed problem (the
 * database message, which may name values, never reaches the client);
 * anything else is returned unchanged.
 */
export function lifecycleProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const failure = databaseFailure(error);
  const status = failure?.prefix === undefined ? undefined : REFUSALS[failure.prefix];
  if (status === undefined) return error;
  const code = `tenancy.${failure!.prefix!.slice('core.'.length)}`;
  switch (status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
  }
}

function contextOf(caller: LifecycleCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

interface ChangeRow extends Record<string, unknown> {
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

function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

/** One status change of a tenant under RLS in the transaction's scope, or undefined. */
export async function readTenantStatusChange(
  tx: ContextTransaction,
  tenantId: string,
  changeId: string,
): Promise<TenantStatusChange | undefined> {
  if (!UUID.test(tenantId) || !UUID.test(changeId)) return undefined;
  // Times as epoch milliseconds, so the result does not depend on how the
  // driver parses timestamptz.
  const result = await tx.execute<ChangeRow>(
    // A pending request past its end reads as lapsed before anyone touches
    // it again (review nit); the database marks it on the next change.
    sql`SELECT c.id::text, c.tenant_id::text, c.from_status, c.to_status, c.approval,
               CASE WHEN c.state = 'pending' AND c.expires_at <= pg_catalog.clock_timestamp()
                    THEN 'expired' ELSE c.state END AS state,
               c.reason_code, c.requested_by::text,
               (extract(epoch FROM c.requested_at) * 1000)::float8 AS requested_at_ms,
               (extract(epoch FROM c.expires_at) * 1000)::float8 AS expires_at_ms,
               c.decided_by::text,
               (extract(epoch FROM c.decided_at) * 1000)::float8 AS decided_at_ms,
               (extract(epoch FROM c.applied_at) * 1000)::float8 AS applied_at_ms,
               c.review_state, c.reviewed_by::text,
               (extract(epoch FROM c.reviewed_at) * 1000)::float8 AS reviewed_at_ms
          FROM core.tenant_status_changes c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.id = ${changeId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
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

/**
 * Runs one lifecycle action at most once per key: the key belongs to the
 * caller on the franchise's tenant; `call` returns the change id the
 * database function returned. Then re-reads the change (also on a replay).
 */
async function lifecycleWrite(
  db: Database,
  request: LifecycleWrite,
  statusCode: 200 | 201,
  call: (tx: ContextTransaction) => Promise<string>,
): Promise<LifecycleOutcome> {
  if (!UUID.test(request.tenantId) || !request.caller.tenantIds.includes(request.tenantId)) {
    throw new NotFoundException();
  }
  const context = contextOf(request.caller);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const id = await call(tx);
        return {
          result: { statusCode, resourceType: 'core.tenant_status_change', resourceId: id },
          value: id,
        };
      },
    );
  } catch (error) {
    throw lifecycleProblem(error);
  }
  const id = outcome.result.resourceId;
  if (id === null || !UUID.test(id)) throw new Error('tenancy.lifecycle_result_invalid');
  const change = await withTransactionContext(db, context, (tx) =>
    readTenantStatusChange(tx, request.tenantId, id),
  );
  if (change === undefined) throw new NotFoundException();
  return { outcome, change };
}

async function changeId(tx: ContextTransaction, query: ReturnType<typeof sql>): Promise<string> {
  const result = await tx.execute<{ id: string }>(query);
  return result.rows[0]!.id;
}

/**
 * Asks for one FMS-08 transition (core.set_tenant_status()): applied at once
 * for the steps before activation and for a suspension (which then waits
 * for its review); a pending request for activation, reinstatement, expiry,
 * termination and exit (Decisions 9 and 12).
 */
export function requestTenantStatusChange(
  db: Database,
  request: LifecycleWrite & { readonly body: TenantStatusChangeRequest },
): Promise<LifecycleOutcome> {
  const { body } = request;
  return lifecycleWrite(db, request, 201, (tx) =>
    changeId(
      tx,
      sql`SELECT core.set_tenant_status(${request.tenantId}::uuid, ${body.toStatus},
                                        ${body.reasonCode}, ${body.reason ?? null})::text AS id`,
    ),
  );
}

/** Applies a pending two-person change as its second person (Decision 9). */
export function approveTenantStatusChange(
  db: Database,
  request: LifecycleWrite & { readonly changeId: string },
): Promise<LifecycleOutcome> {
  return lifecycleWrite(db, request, 200, async (tx) => {
    await ensureChangeOfTenant(tx, request.tenantId, request.changeId);
    return changeId(
      tx,
      sql`SELECT core.approve_tenant_status_change(${request.changeId}::uuid)::text AS id`,
    );
  });
}

/** Closes a pending two-person change without applying it; the requester may withdraw. */
export function rejectTenantStatusChange(
  db: Database,
  request: LifecycleWrite & {
    readonly changeId: string;
    readonly body: RejectTenantStatusChangeRequest;
  },
): Promise<LifecycleOutcome> {
  return lifecycleWrite(db, request, 200, async (tx) => {
    await ensureChangeOfTenant(tx, request.tenantId, request.changeId);
    return changeId(
      tx,
      sql`SELECT core.reject_tenant_status_change(${request.changeId}::uuid,
                                                  ${request.body.reasonCode})::text AS id`,
    );
  });
}

/** The review of a suspension by a second HQ approver (Decision 12). */
export function reviewTenantSuspension(
  db: Database,
  request: LifecycleWrite & { readonly changeId: string; readonly body: ReviewSuspensionRequest },
): Promise<LifecycleOutcome> {
  return lifecycleWrite(db, request, 200, async (tx) => {
    await ensureChangeOfTenant(tx, request.tenantId, request.changeId);
    return changeId(
      tx,
      sql`SELECT core.review_tenant_suspension(${request.changeId}::uuid, ${request.body.outcome},
                                               ${request.body.reasonCode})::text AS id`,
    );
  });
}

/** A change id that belongs to another tenant than the route's answers 404 (PG-8). */
async function ensureChangeOfTenant(
  tx: ContextTransaction,
  tenantId: string,
  id: string,
): Promise<void> {
  if (!UUID.test(id)) throw new NotFoundException();
  const result = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM core.tenant_status_changes c
                        WHERE c.tenant_id = ${tenantId}::uuid AND c.id = ${id}::uuid) AS found`,
  );
  if (result.rows[0]?.found !== true) throw new NotFoundException();
}

/** Whether a tenant may recruit or enrol now, and if not, why. */
export interface LifecycleDecision {
  readonly allowed: boolean;
  readonly reasonCode: LifecycleRefusalCode | null;
}

/**
 * Asks the database whether a tenant may recruit (new leads, applications,
 * offers) or enrol (new enrollments) now (core.tenant_lifecycle_refusal()):
 * the tenant and every franchise or master franchise above it must be
 * active. The codes are for staff and logs; task 21 shows public callers
 * one generic "not accepting applications" message (review N3).
 * Admissions and SIS call it before they act for a tenant; existing
 * students' records and learning are never checked against the status
 * (FMS-08, REG-06, FINF-07). It reads only `core`, so call it in its own
 * transaction, or from a definer function of the calling module inside the
 * database, never inside a transaction that touches another module (D9).
 */
export async function tenantLifecycleDecision(
  tx: ContextTransaction,
  tenantId: string,
  activity: LifecycleActivity,
): Promise<LifecycleDecision> {
  if (!UUID.test(tenantId)) return { allowed: false, reasonCode: 'core.tenant_not_found' };
  const result = await tx.execute<{ refusal: LifecycleRefusalCode | null }>(
    sql`SELECT core.tenant_lifecycle_refusal(${tenantId}::uuid, ${activity}) AS refusal`,
  );
  const refusal = result.rows[0]?.refusal ?? null;
  return { allowed: refusal === null, reasonCode: refusal };
}

/**
 * The country a tenant operates in (every franchise has one), or null for
 * an unknown tenant or one without a country (HQ, regions). The enrollment
 * gate (task 16) checks this country's launch policy (REG-01). Like
 * tenantLifecycleDecision(), it answers for any caller, not only one in
 * the tenant's scope (an applicant applies to a franchise they are not a
 * member of): core.tenant_country_code() is a definer that returns the code
 * only. It reads only `core`; call it in its own transaction (D9).
 */
export async function tenantCountryCode(
  tx: ContextTransaction,
  tenantId: string,
): Promise<string | null> {
  if (!UUID.test(tenantId)) return null;
  const result = await tx.execute<{ country_code: string | null }>(
    sql`SELECT core.tenant_country_code(${tenantId}::uuid) AS country_code`,
  );
  return result.rows[0]?.country_code ?? null;
}

/**
 * The country of an active centre in the tenant's own subtree, or null
 * when the id names no such centre (core.centre_country_code()), so a
 * franchise can name only its own centres as a place of delivery (HEF-01).
 * It reads only `core`; call it in its own transaction (D9).
 */
export async function centreCountryCode(
  tx: ContextTransaction,
  tenantId: string,
  centreId: string,
): Promise<string | null> {
  if (!UUID.test(tenantId) || !UUID.test(centreId)) return null;
  const result = await tx.execute<{ country_code: string | null }>(
    sql`SELECT core.centre_country_code(${tenantId}::uuid, ${centreId}::uuid) AS country_code`,
  );
  return result.rows[0]?.country_code ?? null;
}

/** Thrown when a tenant may not recruit or enrol now; `code` is the database's fixed code. */
export class TenantLifecycleRefusedError extends Error {
  override readonly name = 'TenantLifecycleRefusedError';

  constructor(
    readonly code: LifecycleRefusalCode,
    readonly activity: LifecycleActivity,
  ) {
    super(`${code}: the tenant may not ${activity} now`);
  }
}

/** Throws TenantLifecycleRefusedError unless the tenant may recruit now (FMS-08). */
export async function assertTenantMayRecruit(
  tx: ContextTransaction,
  tenantId: string,
): Promise<void> {
  const decision = await tenantLifecycleDecision(tx, tenantId, 'recruit');
  if (!decision.allowed) throw new TenantLifecycleRefusedError(decision.reasonCode!, 'recruit');
}

/** Throws TenantLifecycleRefusedError unless the tenant may enrol now (FMS-07, FMS-08). */
export async function assertTenantMayEnrol(
  tx: ContextTransaction,
  tenantId: string,
): Promise<void> {
  const decision = await tenantLifecycleDecision(tx, tenantId, 'enrol');
  if (!decision.allowed) throw new TenantLifecycleRefusedError(decision.reasonCode!, 'enrol');
}

/**
 * The franchise whose agreement governs a tenant's sales: the tenant itself
 * when it is a franchise or master franchise, the nearest one above a
 * centre, or null for HQ, regions and countries (Milestone 1 task 20).
 * core.governing_franchise_id() is a definer that answers an id only, for
 * any caller. It reads only `core`; call it in its own transaction (D9).
 */
export async function governingFranchiseId(
  tx: ContextTransaction,
  tenantId: string,
): Promise<string | null> {
  if (!UUID.test(tenantId)) return null;
  const result = await tx.execute<{ id: string | null }>(
    sql`SELECT core.governing_franchise_id(${tenantId}::uuid)::text AS id`,
  );
  return result.rows[0]?.id ?? null;
}
