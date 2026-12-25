import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { databaseRefusal } from '../../leads/application/lead-errors.js';

// Database refusals of the application paths turned into fixed problems
// (Milestone 1 task 24; threat model API-5: a database message never
// reaches the client).

/** Database refusal prefixes of the application paths with their problem. */
const REFUSALS: Readonly<Record<string, { readonly status: 403 | 404 | 409 | 422 | 429 }>> = {
  'admissions.application_not_found': { status: 404 },
  'admissions.application_self_only': { status: 404 },
  'admissions.application_bare_draft': { status: 403 },
  'admissions.application_field_locked': { status: 403 },
  'admissions.application_not_editable': { status: 409 },
  'admissions.application_status_invalid': { status: 409 },
  'admissions.application_incomplete': { status: 422 },
  'admissions.catalog_entry_not_open': { status: 409 },
  'admissions.notice_not_valid': { status: 422 },
  'admissions.application_limit': { status: 429 },
  'admissions.document_limit': { status: 429 },
  'admissions.reassign_not_allowed': { status: 403 },
  // A legal hold covers the person or the handling tenant (task 25): a
  // neutral code that never names the hold (SEC-08).
  'admissions.reassignment_blocked': { status: 409 },
  'admissions.reassign_reason_invalid': { status: 422 },
  'admissions.reassign_same_tenant': { status: 409 },
  // A declined offer closes its intake to the person (Decisions 50, task 27).
  'admissions.application_intake_declined': { status: 409 },
  // The handling franchise has ended (Milestone 2 task 10, FMS-10): the
  // gate's own applicant code, also when the database refuses it.
  'admissions.franchise_not_open': { status: 409 },
};

/** A fixed problem for a refusal of the application paths; anything else unchanged. */
export function applicationProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const refusal = databaseRefusal(error);
  if (refusal === undefined) return error;
  if (refusal.sqlState === '23505') {
    if (refusal.constraint === 'applications_one_live_per_intake') {
      return new ConflictException({ code: 'admissions.application_exists' });
    }
    if (refusal.constraint === 'application_documents_file_once') {
      return new ConflictException({ code: 'admissions.document_already_attached' });
    }
  }
  if (refusal.sqlState === '40P01' || refusal.sqlState === '40001') {
    return new ConflictException({ code: 'admissions.retry' });
  }
  const known = refusal.prefix === undefined ? undefined : REFUSALS[refusal.prefix];
  if (known === undefined || refusal.prefix === undefined) return error;
  const code = refusal.prefix;
  switch (known.status) {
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

/** Runs `work` and turns a database refusal into its fixed problem. */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw applicationProblem(error);
  }
}
