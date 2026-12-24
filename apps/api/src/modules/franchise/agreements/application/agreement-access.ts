import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { AgreementVersion } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { ESignatureError } from '../domain/e-signature.js';

// Franchise agreements, franchise types and territory rights (Milestone 1
// task 20; FMS-02, FMS-03, FMS-06; milestone Q-19; decision log 2026-12-22).
//
// HQ staff act in their own tenant scope on app_api: it holds HQ and, by
// the franchise_director role's inheritance, every franchise below it. The
// route rule (`franchise.agreement.approve` on the tenant in the path)
// decides who may act; the database decides what may change: only callers
// whose scope holds HQ write, a version changes only while it is a draft
// without signed evidence and without approvals, its signed evidence only
// before the first approval, two different people approve the reviewed
// document, and the version is signed with the second approval in the same
// transaction. A signed or withdrawn version never changes again.
// Territory rights are checked for exclusive overlaps by a definer under
// advisory lock key 15 (FMS-03).
//
// This file holds the callers, their context, the error mapping and the
// audit event; the views, drafts, territory rights and signing each have
// their own file.

/** The signed-in HQ staff member and their server-side scope. */
export interface AgreementCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every write needs from the request, all from the server side. */
export interface AgreementWrite {
  readonly caller: AgreementCaller;
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the version as it now stands. */
export interface VersionOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly version: AgreementVersion;
}

/** Database refusals with their HTTP status; the code is the message's own `franchise.<code>`. */
const REFUSALS: Readonly<Record<string, 403 | 409 | 422>> = {
  'franchise.permission_denied': 403,
  'franchise.approver_is_preparer': 403,
  'franchise.agreement_version_signed': 409,
  'franchise.agreement_version_locked': 409,
  'franchise.agreement_version_withdrawn': 409,
  'franchise.agreement_transition_invalid': 409,
  'franchise.agreement_ended': 409,
  'franchise.agreement_version_start': 409,
  'franchise.agreement_approvals_missing': 409,
  'franchise.agreement_evidence_missing': 409,
  'franchise.agreement_incomplete': 409,
  'franchise.version_conflict': 409,
  'franchise.territory_conflict': 409,
  // Signing after go-live (Milestone 1 task 50, migration 20261228900200):
  // a term extension needs the renewal decision and a funded teach-out.
  'franchise.renewal_decision_missing': 409,
  'franchise.teach_out_unfunded': 409,
  'franchise.renewal_terms_fixed': 409,
  'franchise.renewal_version_invalid': 422,
  'franchise.agreement_application_invalid': 422,
  'franchise.agreement_too_many_parts': 422,
  'franchise.service_not_permitted': 422,
  'franchise.territory_right_outside_term': 422,
  'franchise.territory_unknown': 422,
  'franchise.centre_not_permitted': 422,
  'franchise.centre_request_start': 422,
};

/** SQLSTATEs: unique violation, exclusion violation, foreign key violation. */
const UNIQUE_VIOLATION = '23505';
const EXCLUSION_VIOLATION = '23P01';
const FOREIGN_KEY_VIOLATION = '23503';

function databaseFailure(error: unknown): { state: string; code: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const state = (current as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
      return { state, code: /^(franchise\.[a-z_]+):/.exec(current.message)?.[1] };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a refusal into a fixed problem: a database message, which may name
 * values, never reaches the client. `uniqueCode` names what a unique
 * violation means on this route. Anything else is returned unchanged (500).
 */
export function agreementProblem(error: unknown, uniqueCode?: string): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof ESignatureError) {
    return new ServiceUnavailableException({ code: error.code });
  }
  const failure = databaseFailure(error);
  if (failure === undefined) return error;
  const status = failure.code === undefined ? undefined : REFUSALS[failure.code];
  if (status === 403) return new ForbiddenException({ code: failure.code });
  if (status === 409) return new ConflictException({ code: failure.code });
  if (status === 422) return new UnprocessableEntityException({ code: failure.code });
  // The overlap trigger raises its own code (mapped above); this covers an
  // exclusion violation without one, as a fallback (FMS-03).
  if (failure.state === EXCLUSION_VIOLATION) {
    return new ConflictException({ code: 'franchise.territory_conflict' });
  }
  if (failure.state === FOREIGN_KEY_VIOLATION) {
    return new UnprocessableEntityException({ code: 'franchise.territory_unknown' });
  }
  if (failure.state === UNIQUE_VIOLATION && uniqueCode !== undefined) {
    return new ConflictException({ code: uniqueCode });
  }
  return error;
}

/** Runs `work` and turns a refusal into its fixed problem. */
export async function mapped<T>(work: () => Promise<T>, uniqueCode?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw agreementProblem(error, uniqueCode);
  }
}

/**
 * The caller's own scope, which must hold HQ and the franchise; anyone else
 * gets 404 (an object outside the caller's scope is not found, TEN-01).
 */
export function agreementContext(caller: AgreementCaller, tenantId: string): TransactionContext {
  if (
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The audit event of one agreement step: ids and codes only (D12). */
export function auditAgreement(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly versionId: string;
    readonly route: string;
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    // Approvals and signing are admin decisions; drafting is API activity.
    category:
      input.action.endsWith('.approved') || input.action.endsWith('.signed')
        ? 'admin'
        : 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: {
      type: 'franchise.agreement_version',
      id: input.versionId,
      tenantId: input.tenantId,
    },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Epoch milliseconds as an ISO 8601 string. */
export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** The idempotent result of a step on `versionId`. */
export function written(versionId: string, statusCode = 200) {
  return {
    result: { statusCode, resourceType: 'franchise.agreement_version', resourceId: versionId },
    value: versionId,
  };
}
