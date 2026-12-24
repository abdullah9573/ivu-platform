import { NotFoundException } from '@nestjs/common';
import type { ApplicationStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import { equivalenceProblem } from './equivalence-errors.js';

// What the equivalence reads and writes share (Milestone 1 task 56;
// CMS-ADM-06, HEF-02), split from equivalence.ts: the callers and their
// scopes, the audit event and the error mapping.

/** A staff member and their server-side scope (loadCallerAccess). */
export interface EquivalenceCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a counsellor's write needs from the request, all from the server side. */
export interface TenantEquivalenceWrite {
  readonly caller: EquivalenceCaller;
  /** The handling tenant the route names. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** What an HQ approver's write needs from the request, all from the server side. */
export interface HqEquivalenceWrite {
  readonly caller: EquivalenceCaller;
  readonly idempotency: IdempotencyRequest;
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** The counsellor's transaction: the path's tenant only (TEN-01). */
export function tenantContext(caller: EquivalenceCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ approver's transaction: the caller's whole scope, so an HQ role
 * that inherits down reads every franchise's applications (as the HQ
 * eligibility officer does, task 26); the definers check HQ itself is in it.
 */
export function hqContext(caller: EquivalenceCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** A database timestamp as an ISO instant. */
export function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

/** A database date as YYYY-MM-DD. */
export function isoDate(value: unknown): string {
  return String(value).slice(0, 10);
}

/** The route template of a write, for its audit event. */
export function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

/** The audit event of an equivalence step: ids and codes only (D12). */
export async function auditEquivalence(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly requestId: string;
    readonly route: string;
    readonly reasonCode?: string;
    readonly category?: 'api_activity' | 'data_access';
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: input.category ?? 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target: { type: 'admissions.credit_transfer_request', id: input.requestId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Runs `work`, turning database refusals into fixed problems. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw equivalenceProblem(error);
  }
}

// ---------------------------------------------------------------------------
// The read views
// ---------------------------------------------------------------------------

/** The application facts a credit-transfer step reads. */
export interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
  status: ApplicationStatus;
}

/** The submitted application as the caller's RLS shows it, or 404. */
export async function applicationFacts(
  tx: ContextTransaction,
  applicationId: string,
  handlingTenantId: string | null,
): Promise<ApplicationFacts> {
  const result = await tx.execute<ApplicationFacts>(
    sql`SELECT a.id::text, a.application_number, a.person_id::text,
               a.handling_tenant_id::text, a.status
          FROM admissions.applications a
         WHERE a.id = ${applicationId}::uuid AND a.submitted_at IS NOT NULL
           AND a.status <> 'withdrawn'
           ${handlingTenantId === null ? sql`` : sql`AND a.handling_tenant_id = ${handlingTenantId}::uuid`}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}
