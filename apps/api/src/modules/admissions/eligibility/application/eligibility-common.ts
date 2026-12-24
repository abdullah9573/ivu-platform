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
import { eligibilityProblem } from './eligibility-errors.js';

// What the eligibility steps and the staff document reader share
// (Milestone 1 task 26): the caller, the transaction contexts, the audit
// event, the problem mapping and the application read. Split out of
// eligibility.ts under the size rule (owner decision 2026-12-24).

/** A staff member and their server-side scope (loadCallerAccess). */
export interface EligibilityCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** The counsellor's transaction: the path's tenant only (TEN-01). */
export function tenantContext(caller: EligibilityCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ officer's transaction: the caller's whole scope, so an HQ role that
 * inherits down reads every franchise's applications (as HQ's reassignment
 * does, task 24); the definers check HQ itself is in it.
 */
export function hqContext(caller: EligibilityCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** A timestamp as ISO 8601. */
export function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

/** The audit route of a write (the template only, without the method). */
export function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

/** The audit event of an eligibility step: ids and codes only (D12). */
export async function auditEligibility(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly applicationId: string;
    readonly route: string;
    readonly reasonCode?: string;
    readonly category?: 'api_activity' | 'data_access';
    /** A download names the document it served (security review of task 26). */
    readonly documentId?: string;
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
    target:
      input.documentId === undefined
        ? { type: 'admissions.application', id: input.applicationId }
        : { type: 'admissions.application_document', id: input.documentId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Runs `work`, turning database refusals into fixed problems. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw eligibilityProblem(error);
  }
}

/** The application facts every step reads. */
export interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
  program_version_id: string;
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
               a.handling_tenant_id::text, a.program_version_id::text, a.status
          FROM admissions.applications a
         WHERE a.id = ${applicationId}::uuid AND a.submitted_at IS NOT NULL
           AND a.status <> 'withdrawn'
           ${handlingTenantId === null ? sql`` : sql`AND a.handling_tenant_id = ${handlingTenantId}::uuid`}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}
