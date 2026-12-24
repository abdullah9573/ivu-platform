import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';

// Tenant offboarding of an exited franchise (Milestone 1 task 52, go-live
// gate (e); SRS TEN-09; migrations 20261230800000 to 20261230800600).
// Every HQ step needs `core.tenant.offboard` on the franchise (the route)
// and the database checks it again (core.caller_may_offboard_tenant(): a
// standard HQ grant, the franchise exited):
//
//   open          one checklist per exited franchise;
//   identities    verifies that the exit (task 51) left no live membership,
//                 grant or invitation, and records it;
//   domains       revokes every domain of the franchise and its centres
//                 (franchise transaction), then records and stamps;
//   integrations  disables every payment provider account (finance
//                 transaction), refused while a payment, checkout or refund
//                 is in progress, then records and stamps;
//   local copies  deletes every lead that never became an application, one
//                 per admissions transaction (deleteOffboardingLead()): the
//                 claim takes the holds lock and refuses under a tenant
//                 legal hold, the key is destroyed and the shred recorded
//                 before the commit (D14), so the name and contact are
//                 unreadable and no duplicate check matches the lead; under
//                 a hold the leads are recorded as pending and the admissions
//                 worker deletes them after the release; records what was
//                 deleted and what is kept, and why (the student record,
//                 finance and audit evidence stay: HQ keeps the
//                 authoritative record and the legal retention);
//   export        optional: the franchise's own operational records, through
//                 core.data_exports (task 57: a second person approves at
//                 /v1/data-exports after reading the recipient and basis at
//                 /v1/offboarding-exports/{id}), to a recipient HQ verified;
//                 counts only without a lawful basis, one row per record
//                 with student numbers under one; the requester releases it
//                 once approved; the recipient downloads it with five-minute
//                 single-use links for 7 days, then the bytes are purged;
//   submit        once every step is done;
//   review        an independent reviewer (`core.offboarding.review`) who
//                 ran no step and took no part in the export closes it.
//
// Each module is read or written in a transaction of its own (D9). The
// stamp, its evidence and its audit event commit together with the
// idempotency key; a step already stamped answers its stored result for
// the same key and is refused without it (`core.offboarding_step_done`).
//
// This file holds the callers, the HQ context, the error mapping, the audit
// event and the idempotent write; each group of steps has its own file.

/** The calling HQ person and their server-side scope. */
export interface OffboardingCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every write needs from the request, all from the server side. */
export interface OffboardingWrite {
  readonly caller: OffboardingCaller;
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** The outcome of a write with the checklist after it. */
export interface OffboardingOutcome<B> {
  readonly outcome: IdempotentOutcome<string>;
  readonly body: B;
}

/** A canonical UUID. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** HQ's own scope, which must hold HQ and the franchise; anyone else gets 404. */
export function hqContext(caller: OffboardingCaller, tenantId: string): TransactionContext {
  if (
    !UUID.test(tenantId) ||
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** Database refusals with their HTTP status; the code is the message's own prefix. */
const REFUSALS: Readonly<Record<string, number>> = {
  'core.permission_denied': 403,
  'core.offboarding_reviewer_not_independent': 403,
  'core.offboarding_start': 422,
  'core.offboarding_fixed': 409,
  'core.offboarding_closed': 409,
  'core.offboarding_not_submitted': 409,
  'core.offboarding_submitted': 409,
  'core.offboarding_access_left': 409,
  'core.offboarding_domains_left': 409,
  'core.offboarding_integrations_left': 409,
  'core.offboarding_evidence_missing': 409,
  'core.offboarding_export_invalid': 422,
  'core.offboarding_incomplete': 409,
  'core.offboarding_export_open': 409,
  'core.export_recipient_invalid': 422,
  'core.export_lawful_basis_required': 422,
  'core.export_not_approved': 409,
  'core.export_expired': 409,
  'core.export_larger_than_approved': 422,
  'core.export_too_large': 422,
  'core.export_size_invalid': 422,
  'core.reason_invalid': 422,
  'core.export_rate_limited': 409,
  'core.export_bulk_open': 409,
  'core.export_no_auditor': 409,
  'core.export_not_found': 404,
  'core.offboarding_payments_open': 409,
  'core.offboarding_leads_left': 409,
  'privacy.tenant_on_hold': 409,
  'core.export_recipient_fixed': 409,
  'core.export_link_limit': 409,
  'core.export_approver_is_requester': 403,
  'core.export_not_pending': 409,
  'core.export_scope_invalid': 422,
  'core.sign_in_required': 403,
  'privacy.permission_denied': 403,
  'franchise.permission_denied': 403,
  'franchise.domain_fixed': 409,
  'franchise.domain_transition_invalid': 409,
};

/** The messages of an error and its causes, for the refusal prefixes. */
export function errorText(error: unknown): string {
  let text = '';
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    text += ` ${current.message}`;
    current = current.cause;
  }
  return text;
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** Maps a database refusal to its problem; anything else is returned unchanged. */
export function offboardingProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const text = errorText(error);
  for (const [code, status] of Object.entries(REFUSALS)) {
    if (text.includes(`${code}:`)) {
      if (status === 403) return new ForbiddenException({ code });
      if (status === 404) return new NotFoundException();
      if (status === 422) return new UnprocessableEntityException({ code });
      return new HttpException({ code }, status);
    }
  }
  if (errorCode(error) === '23505' && /tenant_offboardings_one_per_tenant/.test(text)) {
    return new ConflictException({ code: 'core.offboarding_exists' });
  }
  return error;
}

/** Runs `work` and turns a database refusal into its problem. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw offboardingProblem(error);
  }
}

/** A nullable timestamp as an ISO 8601 string, or null. */
export function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/** The audit event of one offboarding step: ids, codes and counts only (D12). */
export function auditOffboarding(
  tx: ContextTransaction,
  write: OffboardingWrite,
  input: {
    readonly action: string;
    readonly targetId: string;
    readonly targetType?: string;
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: write.tenantId,
    occurredAt: new Date(),
    category: 'admin',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: write.caller.personId },
    target: {
      type: input.targetType ?? 'core.tenant_offboarding',
      id: input.targetId,
      tenantId: write.tenantId,
    },
    route: write.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** One idempotent HQ write on the checklist; `work` returns the checklist id. */
export function offboardingWrite(
  db: Database,
  write: OffboardingWrite,
  statusCode: 200 | 201,
  work: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      hqContext(write.caller, write.tenantId),
      { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
      async (tx) => {
        const id = await work(tx);
        return {
          result: { statusCode, resourceType: 'core.tenant_offboarding', resourceId: id },
          value: id,
        };
      },
    ),
  );
}

/**
 * A step already done: the same key answers its stored result, any other
 * key is refused with `code` (the write never runs its work).
 */
export function storedOrRefused(
  db: Database,
  write: OffboardingWrite,
  statusCode: 200 | 201,
  code: string,
): Promise<IdempotentOutcome<string>> {
  return offboardingWrite(db, write, statusCode, () =>
    Promise.reject(new ConflictException({ code })),
  );
}
