import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { databaseRefusal } from '../../leads/application/lead-errors.js';

// Database refusals of the offer, waitlist and appeal paths turned into
// fixed problems (threat model API-8: a database message never reaches the
// client). Milestone 1 task 27; migrations 20261224200200 and 20261224200300;
// condition waivers task 27b, migration 20261230200100.

/** Database refusal prefixes with their status and API code. */
const REFUSALS: Readonly<
  Record<string, { readonly status: 403 | 404 | 409 | 422; readonly code: string }>
> = {
  'admissions.application_not_found': { status: 404, code: 'not_found' },
  'admissions.offer_not_found': { status: 404, code: 'not_found' },
  'admissions.appeal_not_found': { status: 404, code: 'not_found' },
  'admissions.waiver_not_found': { status: 404, code: 'not_found' },
  // The route's permission guard refuses first; this is the database's wall.
  'admissions.permission_denied': { status: 403, code: 'admissions.permission_denied' },
  'admissions.offer_self_decision': { status: 403, code: 'admissions.offer_self_decision' },
  // Decisions 50: the appeal is decided by someone with no earlier decision.
  'admissions.appeal_independence_required': {
    status: 403,
    code: 'admissions.appeal_independence_required',
  },
  // Two different officers uphold an eligibility appeal (owner decision 2026-12-24).
  'admissions.appeal_second_officer_required': {
    status: 403,
    code: 'admissions.appeal_second_officer_required',
  },
  // Two different HQ people decide a waiver, never its requester (owner
  // decision 2026-12-24, task 27b).
  'admissions.waiver_self_decision': { status: 403, code: 'admissions.waiver_self_decision' },
  'admissions.waiver_second_approver_required': {
    status: 403,
    code: 'admissions.waiver_second_approver_required',
  },
  'admissions.application_not_open': { status: 409, code: 'admissions.application_not_open' },
  'admissions.waiver_not_open': { status: 409, code: 'admissions.waiver_not_open' },
  'admissions.waiver_exists': { status: 409, code: 'admissions.waiver_exists' },
  // HQ is deciding a waiver of the condition: the counsellor waits for it.
  'admissions.waiver_open': { status: 409, code: 'admissions.waiver_open' },
  'admissions.waiver_decided': { status: 409, code: 'admissions.waiver_decided' },
  'admissions.waiver_step_invalid': { status: 409, code: 'admissions.waiver_step_invalid' },
  // Only reachable through a code bug: the API runs the gate first.
  'admissions.gate_required': { status: 409, code: 'admissions.gate_required' },
  'admissions.application_status_invalid': {
    status: 409,
    code: 'admissions.application_status_invalid',
  },
  'admissions.offer_live': { status: 409, code: 'admissions.offer_live' },
  // Decisions 51: eligibility or identity not settled.
  'admissions.offer_blocked': { status: 409, code: 'admissions.offer_blocked' },
  'admissions.offer_not_open': { status: 409, code: 'admissions.offer_not_open' },
  // Task 28: the accepted offer has become a student record.
  'admissions.offer_enrolled': { status: 409, code: 'admissions.offer_enrolled' },
  'admissions.offer_expired': { status: 409, code: 'admissions.offer_expired' },
  'admissions.offer_limit': { status: 409, code: 'admissions.offer_limit' },
  'admissions.decision_limit': { status: 409, code: 'admissions.decision_limit' },
  'admissions.exception_pending': { status: 409, code: 'admissions.exception_pending' },
  'admissions.condition_decided': { status: 409, code: 'admissions.condition_decided' },
  'admissions.appeal_not_open': { status: 409, code: 'admissions.appeal_not_open' },
  'admissions.appeal_window_closed': { status: 409, code: 'admissions.appeal_window_closed' },
  'admissions.appeal_exists': { status: 409, code: 'admissions.appeal_exists' },
  'admissions.appeal_decided': { status: 409, code: 'admissions.appeal_decided' },
  // CMS-ADM-06: an appeal never skips the equivalence workflow (task 56).
  'admissions.equivalence_required': { status: 409, code: 'admissions.equivalence_required' },
  'admissions.eligibility_step_invalid': {
    status: 409,
    code: 'admissions.eligibility_step_invalid',
  },
  'admissions.decision_reason_invalid': {
    status: 422,
    code: 'admissions.decision_reason_invalid',
  },
  'admissions.offer_invalid': { status: 422, code: 'admissions.offer_invalid' },
  'admissions.condition_invalid': { status: 422, code: 'admissions.condition_invalid' },
  'admissions.appeal_invalid': { status: 422, code: 'admissions.appeal_invalid' },
  'admissions.waiver_invalid': { status: 422, code: 'admissions.waiver_invalid' },
  'admissions.waiver_reason_invalid': { status: 422, code: 'admissions.waiver_reason_invalid' },
};

/** A fixed problem for a refusal of the offer paths; anything else is returned unchanged. */
export function offerProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  // Two steps of one application raced (a unique place) or a deadlock:
  // nothing changed; the client retries with the same key.
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'admissions.retry' });
  }
  if (refusal.sqlState === '23505') {
    if (refusal.constraint === 'offers_one_live_per_application') {
      return new ConflictException({ code: 'admissions.offer_live' });
    }
    if (refusal.constraint === 'decision_appeals_once') {
      return new ConflictException({ code: 'admissions.appeal_exists' });
    }
    if (
      refusal.constraint === 'eligibility_decisions_sequence_unique' ||
      refusal.constraint === 'condition_waiver_decisions_sequence_unique'
    ) {
      return new ConflictException({ code: 'admissions.retry' });
    }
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
