import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

// Database refusals of the safeguarding definers turned into fixed problems
// (threat model API-8: a database message can quote a value and never
// reaches the client). Milestone 1 task 45, migration 20261224300500. A
// refusal never says why a case is missing or held: another officer's case,
// a franchise caller and an unknown id all get the same 404.

const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422 | 429; readonly code: string }>
> = {
  // The route's permission guard refuses first: defense in depth.
  'services.permission_denied': { status: 403, code: 'services.permission_denied' },
  'services.self_grant': { status: 403, code: 'services.self_grant' },
  'services.case_not_found': { status: 404, code: 'not_found' },
  'services.case_closed': { status: 409, code: 'services.case_closed' },
  'services.version_conflict': { status: 409, code: 'services.version_conflict' },
  'services.case_note_limit': { status: 409, code: 'services.case_note_limit' },
  'services.assignee_invalid': { status: 422, code: 'services.assignee_invalid' },
  'services.designation_invalid': { status: 422, code: 'services.designation_invalid' },
  'services.outcome_invalid': { status: 422, code: 'services.outcome_invalid' },
  'services.grant_invalid': { status: 422, code: 'services.grant_invalid' },
  'services.report_invalid': { status: 422, code: 'services.report_invalid' },
  'services.page_invalid': { status: 422, code: 'services.page_invalid' },
  // At most 5 reports per person in 24 hours (task 45: "a flood from one
  // person is refused").
  'services.report_limit': { status: 429, code: 'services.safeguarding_report_limit' },
  // At most 30 reads of the eligible-officer list an hour per lead.
  'services.eligibility_read_limit': { status: 429, code: 'services.eligibility_read_limit' },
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

/** A fixed problem for a refusal of the safeguarding paths; anything else is returned unchanged. */
export function safeguardingProblem(error: unknown): unknown {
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
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw safeguardingProblem(error);
  }
}
