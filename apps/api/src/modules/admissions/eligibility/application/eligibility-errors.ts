import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { databaseRefusal } from '../../leads/application/lead-errors.js';

// Database refusals of the eligibility paths turned into fixed problems
// (threat model API-8: a database message never reaches the client).
// Milestone 1 task 26; migration 20261224110300.

/** Database refusal prefixes with their status and API code. */
const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422; readonly code: string }>
> = {
  'admissions.application_not_found': { status: 404, code: 'not_found' },
  'admissions.document_not_found': { status: 404, code: 'not_found' },
  // The route's permission guard refuses first; this is the database's wall.
  'admissions.permission_denied': { status: 403, code: 'admissions.permission_denied' },
  'admissions.eligibility_self_decision': {
    status: 403,
    code: 'admissions.eligibility_self_decision',
  },
  // Two different HQ officers approve an exception (owner decision 2026-12-24).
  'admissions.eligibility_second_approver_required': {
    status: 403,
    code: 'admissions.eligibility_second_approver_required',
  },
  'admissions.application_not_open': { status: 409, code: 'admissions.application_not_open' },
  'admissions.eligibility_rule_missing': {
    status: 409,
    code: 'admissions.eligibility_rule_missing',
  },
  'admissions.eligibility_decided': { status: 409, code: 'admissions.eligibility_decided' },
  'admissions.eligibility_step_invalid': {
    status: 409,
    code: 'admissions.eligibility_step_invalid',
  },
  'admissions.eligibility_checks_missing': {
    status: 409,
    code: 'admissions.eligibility_checks_missing',
  },
  // A foreign credential waits for the equivalence workflow (CMS-ADM-06, task 56).
  'admissions.equivalence_required': { status: 409, code: 'admissions.equivalence_required' },
  'admissions.foreign_credential_recorded': {
    status: 409,
    code: 'admissions.foreign_credential_recorded',
  },
  // The check's finding is an equivalence decision now (task 56).
  'admissions.equivalence_settled': { status: 409, code: 'admissions.equivalence_settled' },
  // Nobody with a part in the equivalence decides the exception (task 56).
  'admissions.exception_independence_required': {
    status: 403,
    code: 'admissions.exception_independence_required',
  },
  'admissions.eligibility_check_limit': {
    status: 409,
    code: 'admissions.eligibility_check_limit',
  },
  'admissions.document_not_available': { status: 409, code: 'admissions.document_not_available' },
  'admissions.eligibility_check_unknown': {
    status: 422,
    code: 'admissions.eligibility_check_unknown',
  },
  'admissions.eligibility_check_invalid': {
    status: 422,
    code: 'admissions.eligibility_check_invalid',
  },
  'admissions.eligibility_document_invalid': {
    status: 422,
    code: 'admissions.eligibility_document_invalid',
  },
  'admissions.eligibility_reason_invalid': {
    status: 422,
    code: 'admissions.eligibility_reason_invalid',
  },
  'admissions.identity_document_invalid': {
    status: 422,
    code: 'admissions.identity_document_invalid',
  },
};

/** A fixed problem for a refusal of the eligibility paths; anything else is returned unchanged. */
export function eligibilityProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  // Two steps of one application raced (the chain's unique place) or a
  // deadlock: nothing changed; the client retries with the same key.
  if (
    refusal.sqlState === '40P01' ||
    refusal.sqlState === '40001' ||
    (refusal.sqlState === '23505' && refusal.constraint === 'eligibility_decisions_sequence_unique')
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
