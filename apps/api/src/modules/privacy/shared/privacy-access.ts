import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type Principal,
  type RequestAuthorization,
  type TransactionContext,
} from '../../../platform/index.js';

// Shared pieces of the privacy routes (Milestone 1 task 46; SRS SEC-08;
// threat model API-2, API-8, AUD-5). The caller and their scope come only
// from the guards (TEN-01). Every privacy row lives on the HQ tenant: staff
// act in their own scope (which holds HQ), a subject in self scope (an
// empty tenant list; the self policies name them). A database refusal
// becomes a fixed code and never echoes the database message; a refused
// decision (four eyes, permission) is audited as denied in a transaction
// of its own.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in person and their server-side tenant scope. */
export interface PrivacyCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** The caller as the policy guard established it (staff routes). */
export function privacyCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): PrivacyCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The signed-in person of a self route. */
export function selfCaller(principal: Principal | undefined): PrivacyCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return { personId: principal.personId, tenantIds: [] };
}

/** The interceptor's idempotency request of a route marked @Idempotent(). */
export function idempotencyOf(request: IdempotencyRequest | undefined): IdempotencyRequest {
  if (request === undefined) throw new GuardResultMissingError('no idempotency request');
  return request;
}

/**
 * The transaction context of a staff route: the caller's own scope, which
 * holds HQ (privacy rows live there) and, for an HQ role that inherits down,
 * the tenants below (a subject's consents may sit in a franchise). The
 * policy guard checked the permission on the HQ object; a caller whose
 * scope does not hold HQ never reaches here, and this keeps the rule anyway.
 */
export function staffContext(caller: PrivacyCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The transaction context of a self route: no tenant, the person only. */
export function selfContext(caller: PrivacyCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/** The audit route column: the route template without the method. */
export function auditRoute(request: IdempotencyRequest | string): string {
  const route = typeof request === 'string' ? request : request.route;
  return route.replace(/^[A-Z]+ /, '');
}

/** One privacy audit event on the HQ stream: IDs and codes only (AUD-5). */
export async function auditPrivacy(
  tx: ContextTransaction,
  input: {
    readonly actorId: string | null;
    readonly action: string;
    readonly category?: 'admin' | 'data_access';
    readonly outcome?: 'success' | 'denied' | 'failure';
    readonly reasonCode?: string;
    readonly severity?: 'info' | 'medium' | 'high';
    readonly targetType: 'privacy.dsr_request' | 'privacy.legal_hold' | 'privacy.retention';
    readonly targetId?: string;
    readonly subjectPersonId?: string;
    readonly route?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: input.category ?? 'admin',
    action: input.action,
    outcome: input.outcome ?? 'success',
    severity: input.severity ?? (input.outcome === 'denied' ? 'medium' : 'info'),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor:
      input.actorId === null ? { type: 'system', id: null } : { type: 'person', id: input.actorId },
    target: {
      type: input.targetType,
      ...(input.targetId === undefined ? {} : { id: input.targetId }),
      tenantId: HQ_TENANT_ID,
    },
    ...(input.subjectPersonId === undefined ? {} : { subjectPersonId: input.subjectPersonId }),
    ...(input.route === undefined ? {} : { route: input.route }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Database refusal codes (the message prefix) with their status and API code. */
const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422 | 429; readonly code: string }>
> = {
  'privacy.request_needs_person': { status: 403, code: 'privacy.permission_denied' },
  'privacy.permission_denied': { status: 403, code: 'privacy.permission_denied' },
  'privacy.subject_cannot_decide': { status: 403, code: 'privacy.subject_cannot_decide' },
  'privacy.approver_not_independent': { status: 403, code: 'privacy.approver_not_independent' },
  'privacy.second_approver_required': { status: 403, code: 'privacy.second_approver_required' },
  'privacy.request_not_found': { status: 404, code: 'not_found' },
  'privacy.export_not_available': { status: 404, code: 'not_found' },
  'privacy.export_link_invalid': { status: 404, code: 'not_found' },
  'privacy.request_closed': { status: 409, code: 'privacy.request_closed' },
  'privacy.request_status_invalid': { status: 409, code: 'privacy.request_status_invalid' },
  'privacy.request_change_invalid': { status: 409, code: 'privacy.request_status_invalid' },
  'privacy.legal_hold_active': { status: 409, code: 'privacy.legal_hold_active' },
  'privacy.erasure_incomplete': { status: 409, code: 'privacy.erasure_incomplete' },
  'privacy.ticket_open': { status: 409, code: 'privacy.ticket_open' },
  'privacy.legal_hold_missing': { status: 409, code: 'privacy.legal_hold_missing' },
  'privacy.erasure_order': { status: 409, code: 'privacy.erasure_order' },
  'privacy.task_change_invalid': { status: 409, code: 'privacy.task_change_invalid' },
  'privacy.export_change_invalid': { status: 409, code: 'privacy.export_change_invalid' },
  'privacy.hold_change_invalid': { status: 409, code: 'privacy.hold_change_invalid' },
  'privacy.extension_invalid': { status: 422, code: 'privacy.extension_invalid' },
  'privacy.export_link_rate_limited': { status: 429, code: 'privacy.export_link_rate_limited' },
  'core.permission_denied': { status: 403, code: 'privacy.permission_denied' },
  'core.privacy_request_not_allowing': { status: 409, code: 'privacy.request_status_invalid' },
  'core.person_not_found': { status: 404, code: 'not_found' },
  // Invitations an erasure recorded for review (commit review of PR #91).
  'core.candidate_not_found': { status: 404, code: 'not_found' },
  'core.candidate_resolved': { status: 409, code: 'privacy.invitation_already_resolved' },
  'core.candidate_accepted': { status: 409, code: 'privacy.invitation_accepted' },
  'core.candidate_resolution_invalid': { status: 422, code: 'privacy.request_invalid' },
  // Owner decision 2026-12-23: offboard a staff member before erasure.
  'core.person_has_memberships': { status: 409, code: 'privacy.subject_has_memberships' },
};

/** The database refusal behind an error: its SQLSTATE, message prefix and constraint. */
export interface DatabaseRefusal {
  readonly sqlState: string;
  readonly prefix: string | undefined;
  readonly constraint: string | undefined;
}

/** Finds the PostgreSQL error inside a Drizzle error, if any. */
export function databaseRefusal(error: unknown): DatabaseRefusal | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (current as { constraint?: unknown }).constraint;
      return {
        sqlState: code,
        prefix: /^((?:privacy|core)\.[a-z_]+):/.exec(current.message)?.[1],
        constraint: typeof constraint === 'string' ? constraint : undefined,
      };
    }
    current = current.cause;
  }
  return undefined;
}

function exception(status: 403 | 404 | 409 | 422 | 429, code: string): HttpException {
  switch (status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
    case 429:
      return new HttpException({ code }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** A fixed problem for a refusal of the privacy paths; anything else is returned unchanged. */
export function privacyProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof KeyStoreError) {
    // The key store fails closed in production until task 14 (D14).
    return new ServiceUnavailableException({ code: 'privacy.key_store_unavailable' });
  }
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  if (refusal.sqlState === '23505' && refusal.constraint === 'dsr_requests_one_open') {
    return new ConflictException({ code: 'privacy.request_already_open' });
  }
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'privacy.retry' });
  }
  const known = refusal.prefix === undefined ? undefined : REFUSALS[refusal.prefix];
  if (known !== undefined) return exception(known.status, known.code);
  // A CHECK of the tables (a four-eyes constraint behind the guard) or a
  // bad value: refused without the database message.
  if (refusal.sqlState === '23514' || refusal.sqlState === '23502') {
    return new UnprocessableEntityException({ code: 'privacy.request_invalid' });
  }
  return error;
}

/** The outcome of an idempotent privacy write. */
export interface PrivacyWriteOutcome {
  readonly outcome: IdempotentOutcome<string>;
}

/**
 * Runs one idempotent privacy write on the privacy schema's own keys (D9,
 * D13). A refusal is answered with a fixed problem; a refused decision
 * (403) is audited as denied in a transaction of its own (SEC-07: denied
 * attempts are logged).
 */
export async function privacyWrite(
  db: Database,
  input: {
    readonly caller: PrivacyCaller;
    readonly context: TransactionContext;
    readonly idempotency: IdempotencyRequest;
    readonly action: string;
    readonly targetType: 'privacy.dsr_request' | 'privacy.legal_hold';
    readonly targetId?: string;
    readonly resourceType: string;
    readonly statusCode?: 200 | 201;
  },
  work: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  try {
    return await executeIdempotent(
      db,
      input.context,
      { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.caller.personId },
      async (tx) => {
        const resourceId = await work(tx);
        return {
          result: {
            statusCode: input.statusCode ?? 200,
            resourceType: input.resourceType,
            resourceId,
          },
          value: resourceId,
        };
      },
      { keySchema: 'privacy' },
    );
  } catch (error) {
    const problem = privacyProblem(error);
    if (problem instanceof ForbiddenException) {
      const body = problem.getResponse() as { code?: string };
      await withTransactionContext(db, input.context, (tx) =>
        auditPrivacy(tx, {
          actorId: input.caller.personId,
          action: input.action,
          outcome: 'denied',
          reasonCode: (body.code ?? 'privacy.permission_denied').replace(/^privacy\./, ''),
          targetType: input.targetType,
          ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
          route: auditRoute(input.idempotency),
        }),
      );
    }
    throw problem;
  }
}

/** An ISO time from a database value. */
export function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

/** An ISO time or null. */
export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}
