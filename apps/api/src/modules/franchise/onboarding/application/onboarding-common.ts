import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { FilePurpose, LifecycleBlocker } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readFileFacts } from '../../../files/index.js';
import { readTenantCountry, readTenantStatus } from '../../../tenancy/index.js';
import { DomainLookupError } from '../domain/domain-verifier.js';
import { isLifecycleBlocker } from '../domain/onboarding-rules.js';

// What the onboarding, staff-check and lifecycle steps share (Milestone 1
// task 21): the caller's context, fixed problem codes for database
// refusals, the audit event of a step, the evidence check and the reads of
// other modules, each in a transaction of its own (D9).

/** The signed-in staff member and their server-side scope. */
export interface OnboardingCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every write needs from the request, all from the server side. */
export interface OnboardingWrite {
  readonly caller: OnboardingCaller;
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True for a well-formed lower-case UUID. */
export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/**
 * HQ's own scope, which must hold HQ and the franchise; anyone else gets
 * 404 (an object outside the caller's scope is not found, TEN-01).
 */
export function hqContext(caller: OnboardingCaller, tenantId: string): TransactionContext {
  if (
    !isUuid(tenantId) ||
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The caller's own scope, which must hold the tenant (franchise staff included). */
export function tenantContext(caller: OnboardingCaller, tenantId: string): TransactionContext {
  if (!isUuid(tenantId) || !caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** Database refusals with their HTTP status; the code is the message's own `franchise.<code>`. */
const REFUSALS: Readonly<Record<string, 403 | 409 | 422>> = {
  'franchise.permission_denied': 403,
  'franchise.approver_is_preparer': 403,
  'franchise.onboarding_domain_unverified': 409,
  'franchise.onboarding_training_missing': 409,
  'franchise.domain_start': 422,
  'franchise.domain_fixed': 409,
  'franchise.domain_transition_invalid': 409,
  'franchise.teach_out_plan_start': 422,
  'franchise.teach_out_plan_fixed': 409,
  'franchise.teach_out_plan_transition_invalid': 409,
  'franchise.teach_out_plan_closed': 409,
  'franchise.funding_check_start': 422,
  'franchise.funding_check_fixed': 409,
  'franchise.funding_check_decided': 409,
  'franchise.funding_outcome_invalid': 422,
  'franchise.version_conflict': 409,
  'franchise.domain_taken': 409,
  'franchise.staff_check_own_membership': 403,
  'franchise.funding_check_pending': 409,
  // Renewal and remediation (Milestone 1 task 50, migrations 20261228900200
  // and 20261228900300).
  'franchise.renewal_tenant_not_live': 409,
  'franchise.renewal_case_start': 422,
  'franchise.renewal_version_not_current': 409,
  'franchise.renewal_case_fixed': 409,
  'franchise.renewal_case_decided': 409,
  'franchise.renewal_transition_invalid': 409,
  'franchise.renewal_funding_not_fresh': 409,
  'franchise.renewal_version_invalid': 422,
  'franchise.remediation_open': 409,
  'franchise.remediation_item_start': 422,
  'franchise.remediation_item_fixed': 409,
  'franchise.remediation_item_closed': 409,
  'franchise.remediation_evidence_start': 422,
  'franchise.remediation_evidence_missing': 409,
  'franchise.remediation_transition_invalid': 409,
  'franchise.remediation_self_close': 403,
  'franchise.remediation_too_many': 422,
  'franchise.renewal_terms_fixed': 409,
  'franchise.agreement_not_lapsed': 409,
  'franchise.agreement_ended': 409,
  'franchise.agreement_version_start': 409,
  'franchise.agreement_version_locked': 409,
  'franchise.territory_conflict': 409,
  'franchise.territory_right_outside_term': 422,
  'franchise.service_not_permitted': 422,
  // The exit of an ended franchise (task 51; 20261230500100 to 20261230500400).
  'franchise.exit_case_start': 422,
  'franchise.exit_case_fixed': 409,
  'franchise.exit_case_missing': 409,
  'franchise.exit_teach_out_not_active': 409,
  'franchise.exit_access_not_removed': 409,
  'franchise.exit_students_not_moved': 409,
  'franchise.exit_refunds_open': 409,
  'core.permission_denied': 403,
};

/** SQLSTATEs: check violation (the table checks), unique violation, foreign key violation. */
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';

function databaseFailure(error: unknown): { state: string; code: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const state = (current as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
      return { state, code: /^((?:franchise|core)\.[a-z_]+):/.exec(current.message)?.[1] };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a refusal into a fixed problem: a database message, which may name
 * values, never reaches the client. A missing lifecycle precondition is 409
 * with its code. `uniqueCode` names what a unique violation means on the
 * route. Anything else is returned unchanged (500).
 */
export function onboardingProblem(error: unknown, uniqueCode?: string): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof DomainLookupError) {
    return new ServiceUnavailableException({ code: error.code });
  }
  const failure = databaseFailure(error);
  if (failure === undefined) return error;
  if (failure.code !== undefined && isLifecycleBlocker(failure.code)) {
    return failure.code === 'franchise.activation_approver_is_preparer'
      ? new ForbiddenException({ code: failure.code })
      : new ConflictException({ code: failure.code });
  }
  const status = failure.code === undefined ? undefined : REFUSALS[failure.code];
  if (status === 403) return new ForbiddenException({ code: failure.code });
  if (status === 409) return new ConflictException({ code: failure.code });
  if (status === 422) return new UnprocessableEntityException({ code: failure.code });
  if (failure.state === UNIQUE_VIOLATION && uniqueCode !== undefined) {
    return new ConflictException({ code: uniqueCode });
  }
  if (failure.state === CHECK_VIOLATION || failure.state === FOREIGN_KEY_VIOLATION) {
    return new UnprocessableEntityException({ code: 'franchise.onboarding_input_invalid' });
  }
  return error;
}

/** Runs `work`, turning refusals into fixed problems. */
export async function mapped<T>(work: () => Promise<T>, uniqueCode?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw onboardingProblem(error, uniqueCode);
  }
}

/** The audit event of one onboarding step: ids and codes only (D12). */
export function auditStep(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly targetType: string;
    readonly targetId: string;
    readonly route: string;
    readonly reasonCode?: string | undefined;
    readonly admin?: boolean;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    // Approvals and checks are admin decisions; preparing is API activity.
    category: input.admin === true ? 'admin' : 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: input.targetType, id: input.targetId, tenantId: input.tenantId },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * Refuses unless the file is a checked (`available`) upload of the purpose
 * in this tenant (task 6: size, hash, type and malware checked) by the
 * caller, who prepares or submits what it evidences: a later approver or
 * checker never brings the document they decide on (security review of
 * task 21; task 20 asks the same of signed agreements). Read in a
 * transaction of its own (D9); an available file never changes again
 * (core.file_final), so the answer cannot go stale.
 */
export async function assertCheckedFile(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  fileId: string,
  purpose: FilePurpose,
): Promise<void> {
  const facts = await readFileFacts(db, context, tenantId, [fileId]);
  const file = facts.get(fileId);
  if (
    file === undefined ||
    file.purpose !== purpose ||
    file.status !== 'available' ||
    file.uploadedBy !== context.personId
  ) {
    throw new UnprocessableEntityException({ code: 'franchise.evidence_not_checked' });
  }
}

/** The tenant's lifecycle status in the caller's scope (core, its own transaction). */
export async function tenantStatusOf(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<string> {
  const status = await withTransactionContext(db, context, (tx) => readTenantStatus(tx, tenantId));
  if (status === null) throw new NotFoundException();
  return status;
}

/** Refuses unless the franchise is in one of the statuses. */
export async function assertTenantStatus(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  allowed: readonly string[],
): Promise<void> {
  const status = await tenantStatusOf(db, context, tenantId);
  if (!allowed.includes(status)) {
    throw new ConflictException({ code: 'franchise.onboarding_status_invalid' });
  }
}

/**
 * Whether the franchise's country may launch (REG-01, SRS §26 "Unapproved
 * country cannot activate franchise"): compliance.country_launch_refusal(),
 * the compliance module's one definition (its latest policy in effect today
 * approved, with the full legal review and five signatories). The tenant's
 * country comes from core and the answer from compliance, each in its own
 * transaction (D9); the function is called in the database because the
 * compliance module already imports this one (the enrollment gate).
 */
export async function countryBlocker(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<LifecycleBlocker | null> {
  const country = await withTransactionContext(db, context, (tx) =>
    readTenantCountry(tx, tenantId),
  );
  if (country === null) return 'compliance.country_not_approved';
  const refusal = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ refusal: string | null }>(
      sql`SELECT compliance.country_launch_refusal(${country}) AS refusal`,
    );
    return result.rows[0] === undefined
      ? 'compliance.country_not_approved'
      : result.rows[0].refusal;
  });
  if (refusal === null) return null;
  return isLifecycleBlocker(refusal) ? refusal : 'compliance.country_not_approved';
}

/**
 * The franchise preconditions of a lifecycle step that are missing
 * (franchise.lifecycle_blockers(), the definer the lifecycle trigger also
 * calls), for the named requester and, when given, approver.
 */
export async function franchiseBlockers(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  toStatus: 'contracted' | 'active' | 'reinstate',
  requesterId: string | null,
  approverId: string | null,
): Promise<LifecycleBlocker[]> {
  const codes = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ blockers: string[] }>(
      sql`SELECT franchise.lifecycle_blockers(${tenantId}::uuid, ${toStatus},
                                              ${requesterId}::uuid,
                                              ${approverId}::uuid) AS blockers`,
    );
    return result.rows[0]?.blockers ?? [];
  });
  return codes.filter(isLifecycleBlocker);
}

/** Epoch milliseconds to ISO, or null. */
export function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}
