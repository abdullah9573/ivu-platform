import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

// Database refusals of the helpdesk definers turned into fixed problems
// (threat model API-8: a database message can quote a value and never
// reaches the client). Milestone 1 task 55, migration 20261226200200. A
// refusal never says why a ticket is missing: another queue's ticket, a
// complaint about the caller's franchise, a sensitive case and an unknown
// id all get the same 404.

const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422 | 429; readonly code: string }>
> = {
  // The route's permission guard refuses first: defense in depth.
  'services.permission_denied': { status: 403, code: 'services.permission_denied' },
  'services.self_grant': { status: 403, code: 'services.self_grant' },
  'services.ticket_not_found': { status: 404, code: 'not_found' },
  'services.ticket_closed': { status: 409, code: 'services.ticket_closed' },
  'services.requester_erased': { status: 409, code: 'services.requester_erased' },
  'services.version_conflict': { status: 409, code: 'services.version_conflict' },
  'services.message_limit': { status: 409, code: 'services.message_limit' },
  'services.ticket_transition_invalid': {
    status: 409,
    code: 'services.ticket_transition_invalid',
  },
  'services.ticket_invalid': { status: 422, code: 'services.ticket_invalid' },
  'services.appeal_invalid': { status: 422, code: 'services.appeal_invalid' },
  'services.assignee_invalid': { status: 422, code: 'services.assignee_invalid' },
  'services.referral_invalid': { status: 422, code: 'services.referral_invalid' },
  'services.outcome_invalid': { status: 422, code: 'services.outcome_invalid' },
  'services.page_invalid': { status: 422, code: 'services.page_invalid' },
  // Task 55: "a flood from one person is refused" (10 new tickets a day,
  // 30 messages an hour, per person across all tenants).
  'services.ticket_limit': { status: 429, code: 'services.ticket_limit' },
  'services.message_rate_limit': { status: 429, code: 'services.message_rate_limit' },
};

function refusalOf(
  error: unknown,
): { readonly sqlState: string; readonly prefix: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return {
        sqlState: code,
        prefix: /^(services\.[a-z_]+):/.exec(current.message)?.[1],
      };
    }
    current = current.cause;
  }
  return undefined;
}

/** A fixed problem for a refusal of the helpdesk paths; anything else is returned unchanged. */
export function helpdeskProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = refusalOf(error);
  if (refusal === undefined) return error;
  // A deadlock or serialisation failure changed nothing (the transaction
  // and its idempotency key rolled back): the client retries with the same key.
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'services.retry' });
  }
  const known = refusal.prefix === undefined ? undefined : REFUSALS[refusal.prefix];
  if (known === undefined) return error;
  switch (known.status) {
    case 403:
      return new ForbiddenException({ code: known.code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code: known.code });
    case 422:
      return new UnprocessableEntityException({ code: known.code });
    case 429:
      return new HttpException({ code: known.code }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Runs `work` and maps a database refusal to its fixed problem. */
export async function mappedHelpdesk<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw helpdeskProblem(error);
  }
}
