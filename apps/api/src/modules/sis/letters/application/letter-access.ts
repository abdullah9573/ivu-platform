import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { LetterRenderError } from '../domain/letter-pdf.js';

// The callers, refusals, contexts and audit of enrolment letters (Milestone
// 1 task 58; SRS CMS-SIS-06; SEC-07), shared by the student's and the
// registrar's steps; split from letters.ts (size rule SIZE-1).

/** The signed-in staff member and their server-side scope. */
export interface LetterCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A write of the student or the registrar. */
export interface LetterWrite<C> {
  readonly caller: C;
  readonly idempotency: IdempotencyRequest;
}

/** The outcome of a write with the letter after it. */
export interface LetterOutcome<B> {
  readonly outcome: IdempotentOutcome<string>;
  readonly body: B;
}

/** How long a download link lives (the files rule of task 6). */
export const DOWNLOAD_WINDOW_SECONDS = 60;

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

const REFUSALS: Readonly<Record<string, 403 | 404 | 409 | 422 | 429>> = {
  'sis.permission_denied': 403,
  'sis.letter_own': 403,
  'sis.letter_not_found': 404,
  'sis.letter_enrollment_invalid': 404,
  'sis.letter_enrollment_inactive': 409,
  'sis.letter_not_requested': 409,
  'sis.letter_not_issued': 409,
  'sis.version_conflict': 409,
  'sis.letter_facts_changed': 409,
  'sis.letter_file_invalid': 409,
  'sis.letter_file_not_ready': 409,
  'sis.letter_transition_invalid': 409,
  'sis.letter_immutable': 409,
  'sis.page_invalid': 422,
  'sis.letter_limit': 429,
};

function refusalCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const state = (current as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
      return /^(sis\.[a-z_]+):/.exec(current.message)?.[1];
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * A fixed problem for a refusal of the letter definers (threat model
 * API-8: a database message never reaches the client); anything else is
 * returned unchanged.
 */
export function letterProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof LetterRenderError) {
    return new UnprocessableEntityException({ code: error.code });
  }
  const code = refusalCode(error);
  const status = code === undefined ? undefined : REFUSALS[code];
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
    default:
      return error;
  }
}

/** Runs `work`, turning a letter refusal into its fixed problem. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw letterProblem(error);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The student's self scope: no tenant, their own rows only (D4). */
export function selfContext(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

/** The registrar's own scope, which must hold HQ (the route checked the code there). */
export function registrarContext(caller: LetterCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** An instant as ISO text, or null. */
export function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/** A civil date as `YYYY-MM-DD`, or null. */
export function civil(value: Date | string | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/** The audit event of one letter step, on HQ's stream: ids and codes only (D12). */
export function auditLetter(
  tx: ContextTransaction,
  input: {
    readonly personId: string;
    readonly action: string;
    readonly letterId: string;
    readonly route: string;
    readonly category: 'admin' | 'api_activity' | 'data_access';
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: input.category,
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: 'sis.enrolment_letter', id: input.letterId, tenantId: HQ_TENANT_ID },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}
