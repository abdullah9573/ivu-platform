import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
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
} from '../../../../platform/index.js';
import { EnrollmentRefusedError } from '../../../compliance/index.js';
import { CATALOG_ERROR_STATUS, catalogErrorOf } from '../domain/catalog-rules.js';

// Shared pieces of the catalog entry routes (Milestone 1 task 22; threat
// model API-2, API-5, PG-8; SRS §19). The caller and their tenant scope
// come only from the guards (TEN-01); the tenant in the path was checked by
// the policy guard (404 outside the caller's subtree); every write runs at
// most once per Idempotency-Key in admissions' own key table (D9); a
// refusal becomes a fixed code and never echoes the database message.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in staff member and their server-side tenant scope. */
export interface CatalogCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a catalog write needs from the request, all from the server side. */
export interface CatalogWriteRequest {
  readonly caller: CatalogCaller;
  /** The tenant in the path, already checked by the policy guard. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** The caller as the sign-in and policy guards established it. */
export function catalogCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): CatalogCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The write request of a catalog route. */
export function catalogWriteRequest(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  tenantId: string,
  idempotency: IdempotencyRequest | undefined,
): CatalogWriteRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: catalogCaller(principal, authorization), tenantId, idempotency };
}

/** The caller's own scope, never all-tenant scope. */
export function catalogContext(caller: CatalogCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/**
 * The context of the public catalog: no person, no tenant. The public
 * readers are definers that return published rows only; nothing in this
 * context can read a tenant-owned row (TEN-01).
 */
export const PUBLIC_CONTEXT: TransactionContext = {
  tenantIds: [],
  personId: null,
  scopeAll: false,
};

function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a catalog refusal (domain, gate or trigger) into a fixed problem;
 * anything else is returned unchanged. A gate refusal returns its code: the
 * caller is the tenant's own staff (task 16: codes are for staff).
 */
export function catalogProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof EnrollmentRefusedError) {
    return new UnprocessableEntityException({ code: error.code });
  }
  const refusal = catalogErrorOf(error);
  if (refusal !== undefined) {
    const status = CATALOG_ERROR_STATUS[refusal.code];
    if (status === 403) return new ForbiddenException({ code: refusal.code });
    if (status === 409) return new ConflictException({ code: refusal.code });
    return new UnprocessableEntityException({ code: refusal.code });
  }
  const state = sqlStateOf(error);
  if (state === '57014')
    return new ServiceUnavailableException({ code: 'admissions.read_timeout' });
  if (state === '40001' || state === '40P01') {
    return new ConflictException({ code: 'admissions.version_conflict' });
  }
  // The one-live-entry index: a draft or published entry already sells this intake here.
  if (state === '23505') return new ConflictException({ code: 'admissions.catalog_entry_exists' });
  if (state === '42501') return new ForbiddenException({ code: 'admissions.permission_denied' });
  if (state !== undefined && (state === '22023' || state.startsWith('23') || state === 'P0001')) {
    return new UnprocessableEntityException({ code: 'admissions.request_refused' });
  }
  return error;
}

/** Runs `work` and maps its refusals (catalogProblem). */
export async function catalogRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw catalogProblem(error);
  }
}

/**
 * Runs one catalog change at most once per key (SRS §19, D13): the key
 * belongs to the caller on the path's tenant and lives in
 * admissions.idempotency_keys.
 */
export function catalogWrite<T>(
  db: Database,
  request: CatalogWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return catalogRefusalsMapped(() =>
    executeIdempotent(
      db,
      catalogContext(request.caller),
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const { id, value } = await work(tx);
        return { result: { ...result, resourceId: id }, value };
      },
      { keySchema: 'admissions' },
    ),
  );
}

/** Statement timeout of every catalog read. */
export const CATALOG_READ_TIMEOUT_MS = 5_000;

/** Runs a read in `context` with a short statement timeout. */
export function catalogRead<T>(
  db: Database,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return catalogRefusalsMapped(() =>
    withTransactionContext(db, context, work, { statementTimeoutMs: CATALOG_READ_TIMEOUT_MS }),
  );
}

/** The resource id a first run or a replay names. */
export function resourceIdOf(outcome: IdempotentOutcome<unknown>): string {
  const id = outcome.result.resourceId;
  if (id === null) throw new Error('admissions.result_invalid');
  return id;
}

/** Thrown when an entry is not the caller's or not public (404, TEN-01). */
export function notFound(): NotFoundException {
  return new NotFoundException();
}

/**
 * Writes the audit event of a catalog change in the same transaction (D12,
 * SEC-07): codes and IDs only, on the tenant's stream.
 */
export async function auditCatalogWrite(
  tx: ContextTransaction,
  request: CatalogWriteRequest,
  event: { readonly action: string; readonly targetId: string; readonly reasonCode?: string },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: request.tenantId,
    occurredAt: new Date(),
    category: 'admin',
    action: event.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: request.caller.personId },
    target: { type: 'admissions.catalog_entry', id: event.targetId, tenantId: request.tenantId },
    route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(event.reasonCode === undefined ? {} : { reasonCode: event.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** Epoch milliseconds (as the queries read times) to ISO 8601. */
export function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}
