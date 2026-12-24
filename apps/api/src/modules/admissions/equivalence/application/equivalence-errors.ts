import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { databaseRefusal } from '../../leads/application/lead-errors.js';

// Database refusals of the equivalence paths turned into fixed problems
// (threat model API-8: a database message never reaches the client).
// Milestone 1 task 56; migration 20261226100300.

/** Database refusal prefixes with their status and API code. */
const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422; readonly code: string }>
> = {
  'admissions.application_not_found': { status: 404, code: 'not_found' },
  'admissions.credit_transfer_not_found': { status: 404, code: 'not_found' },
  'admissions.document_not_found': { status: 404, code: 'not_found' },
  // The route's permission guard refuses first; this is the database's wall.
  'admissions.permission_denied': { status: 403, code: 'admissions.permission_denied' },
  'admissions.equivalence_self_decision': {
    status: 403,
    code: 'admissions.equivalence_self_decision',
  },
  // Nobody who decided the application's exception or appeal decides its
  // equivalence (task 56 follow-up).
  'admissions.exception_independence_required': {
    status: 403,
    code: 'admissions.exception_independence_required',
  },
  // Two different approvers approve (HEF-02, task 65).
  'admissions.equivalence_second_approver_required': {
    status: 403,
    code: 'admissions.equivalence_second_approver_required',
  },
  'admissions.application_not_open': { status: 409, code: 'admissions.application_not_open' },
  'admissions.credit_transfer_decided': {
    status: 409,
    code: 'admissions.credit_transfer_decided',
  },
  'admissions.credit_transfer_step_invalid': {
    status: 409,
    code: 'admissions.credit_transfer_step_invalid',
  },
  'admissions.credit_transfer_duplicate': {
    status: 409,
    code: 'admissions.credit_transfer_duplicate',
  },
  'admissions.credit_transfer_limit': { status: 409, code: 'admissions.credit_transfer_limit' },
  'admissions.eligibility_decided': { status: 409, code: 'admissions.eligibility_decided' },
  'admissions.document_not_available': { status: 409, code: 'admissions.document_not_available' },
  'admissions.credit_transfer_invalid': {
    status: 422,
    code: 'admissions.credit_transfer_invalid',
  },
  'admissions.credit_transfer_course_invalid': {
    status: 422,
    code: 'admissions.credit_transfer_course_invalid',
  },
  'admissions.credit_transfer_document_invalid': {
    status: 422,
    code: 'admissions.credit_transfer_document_invalid',
  },
  'admissions.equivalence_reason_invalid': {
    status: 422,
    code: 'admissions.equivalence_reason_invalid',
  },
  // No automatic equivalence between frameworks (HEF-02).
  'admissions.equivalence_mapping_invalid': {
    status: 422,
    code: 'admissions.equivalence_mapping_invalid',
  },
  'admissions.equivalence_mapping_required': {
    status: 422,
    code: 'admissions.equivalence_mapping_required',
  },
  // Within one framework the source credits cover the course's (task 56).
  'admissions.equivalence_credits_short': {
    status: 422,
    code: 'admissions.equivalence_credits_short',
  },
  // One source course's credits are spent once (commit security review).
  'admissions.equivalence_credits_exhausted': {
    status: 409,
    code: 'admissions.equivalence_credits_exhausted',
  },
  'admissions.credit_transfer_source_inconsistent': {
    status: 422,
    code: 'admissions.credit_transfer_source_inconsistent',
  },
  'admissions.equivalence_mapping_mismatch': {
    status: 422,
    code: 'admissions.equivalence_mapping_mismatch',
  },
};

/** A fixed problem for a refusal of the equivalence paths; anything else is returned unchanged. */
export function equivalenceProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  // Two decisions of one request raced (the chain's unique place) or a
  // deadlock: nothing changed; the client retries with the same key.
  if (
    refusal.sqlState === '40P01' ||
    refusal.sqlState === '40001' ||
    (refusal.sqlState === '23505' &&
      refusal.constraint === 'credit_transfer_decisions_sequence_unique')
  ) {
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
  }
}
