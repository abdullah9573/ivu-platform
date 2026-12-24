import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

// Database refusals of the lead paths turned into fixed problems (threat
// model API-8: a database message can quote a value and never reaches the
// client). Milestone 1 task 23.

/** Database refusal codes (the message prefix) with their status and API code. */
const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422 | 429; readonly code: string }>
> = {
  // The decision guard of a lead dispute (migration 20261222141100): the
  // route's permission guard refuses first, so this is defense in depth.
  'admissions.permission_denied': { status: 403, code: 'admissions.permission_denied' },
  'admissions.lead_not_found': { status: 404, code: 'not_found' },
  'admissions.dispute_not_found': { status: 404, code: 'not_found' },
  'admissions.lead_status_invalid': { status: 409, code: 'admissions.lead_status_invalid' },
  'admissions.lead_not_checkable': { status: 409, code: 'admissions.lead_not_checkable' },
  'admissions.dispute_not_open': { status: 409, code: 'admissions.dispute_not_open' },
  'admissions.dispute_decision_invalid': {
    status: 422,
    code: 'admissions.dispute_decision_invalid',
  },
  'admissions.duplicate_check_rate_limited': {
    status: 429,
    code: 'admissions.duplicate_check_rate_limited',
  },
  'admissions.duplicate_check_daily_cap': {
    status: 429,
    code: 'admissions.duplicate_check_daily_cap',
  },
  'admissions.contact_evidence_invalid': {
    status: 422,
    code: 'admissions.contact_evidence_invalid',
  },
  'admissions.contact_rate_limited': { status: 429, code: 'admissions.contact_rate_limited' },
  'admissions.lead_daily_cap': { status: 429, code: 'admissions.lead_daily_cap' },
  // HQ's daily lead limit (task 23b): out of range is a bad value.
  'admissions.lead_cap_invalid': { status: 422, code: 'admissions.lead_cap_invalid' },
  'privacy.notice_not_valid': { status: 422, code: 'admissions.consent_notice_invalid' },
  // A hold placed between the check and the shred (task 24): the generic
  // retry answer, never one that names the hold (SEC-08).
  'admissions.lead_shred_held': { status: 409, code: 'admissions.retry' },
  'admissions.lead_shred_invalid': { status: 409, code: 'admissions.lead_status_invalid' },
  // The HQ duplicate-person queue (task 25, migration 20261223180200). An
  // unavailable person (erased, or under a legal hold) gets one generic
  // code that never names a hold (SEC-08).
  'admissions.duplicate_person_not_found': { status: 404, code: 'not_found' },
  'admissions.duplicate_person_action_invalid': {
    status: 422,
    code: 'admissions.duplicate_person_action_invalid',
  },
  'admissions.duplicate_person_transition_invalid': {
    status: 409,
    code: 'admissions.duplicate_person_transition_invalid',
  },
  'admissions.duplicate_person_self_approval': {
    status: 403,
    code: 'admissions.duplicate_person_self_approval',
  },
  'admissions.duplicate_person_unavailable': {
    status: 409,
    code: 'admissions.duplicate_person_unavailable',
  },
  'admissions.version_conflict': { status: 409, code: 'admissions.version_conflict' },
  // Two-officer release of a linked flag (task 28c, migration 20261231000200).
  'admissions.link_release_not_found': { status: 404, code: 'not_found' },
  'admissions.link_release_exists': { status: 409, code: 'admissions.link_release_exists' },
  'admissions.link_release_not_open': { status: 409, code: 'admissions.link_release_not_open' },
  'admissions.link_release_required': { status: 409, code: 'admissions.link_release_required' },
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
        prefix: /^((?:admissions|privacy)\.[a-z_]+):/.exec(current.message)?.[1],
        constraint: typeof constraint === 'string' ? constraint : undefined,
      };
    }
    current = current.cause;
  }
  return undefined;
}

/** The count and the limit of a lead refused at the tenant's daily limit (task 23b). */
export interface LeadDailyCapRefusal {
  readonly leadCount: number;
  readonly dailyCap: number;
}

const DAILY_CAP_MESSAGE =
  /^admissions\.lead_daily_cap: (\d{1,9}) new leads in the last day reach the limit of (\d{1,5})$/;

/**
 * The count and limit of a daily-limit refusal (the lead guard's message,
 * migration 20261229200300), for its audit event only: the message never
 * reaches the client (API-8). Undefined for any other error.
 */
export function leadDailyCapRefusal(error: unknown): LeadDailyCapRefusal | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      if (code !== '54000') return undefined;
      const match = DAILY_CAP_MESSAGE.exec(current.message);
      if (match === null) return undefined;
      return { leadCount: Number(match[1]), dailyCap: Number(match[2]) };
    }
    current = current.cause;
  }
  return undefined;
}

/** A fixed problem for a refusal of the lead paths; anything else is returned unchanged. */
export function leadProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  // One open lead per person and franchise (OPS-02 deduplication in the tenant).
  if (refusal.sqlState === '23505' && refusal.constraint === 'leads_open_email_unique') {
    return new ConflictException({ code: 'admissions.lead_exists' });
  }
  if (refusal.sqlState === '23505' && refusal.constraint === 'duplicate_link_releases_one_live') {
    return new ConflictException({ code: 'admissions.link_release_exists' });
  }
  // A deadlock or serialisation failure changed nothing (the transaction
  // and its idempotency key rolled back): the client retries with the same key.
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'admissions.retry' });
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
