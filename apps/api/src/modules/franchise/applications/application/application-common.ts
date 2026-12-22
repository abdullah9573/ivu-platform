import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  ApplicationOwner,
  FranchiseApplication,
  FranchiseApplicationReview,
  FranchiseApplicationSummary,
} from '@ivu/contracts';
import {
  getCorrelationId,
  storedCiphertext,
  writeAuditEvent,
  type ContextTransaction,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  readChecks,
  readDocuments,
  readOwners,
  type ApplicationRow,
} from '../infrastructure/application-store.js';

// What the applicant and HQ flows share (Milestone 1 task 19): fixed
// problems for database refusals (a database message, which may name
// values, never reaches the client), the audit event of each step (codes and
// ids only, never company or personal data, D12) and the views.

/** Database refusals with their HTTP status; the code is the message's own `franchise.<code>`. */
const REFUSALS: Readonly<Record<string, 403 | 404 | 409 | 422>> = {
  'franchise.permission_denied': 403,
  'franchise.decider_is_reviewer': 403,
  'franchise.decider_opened_review': 403,
  'franchise.check_same_reviewer': 403,
  'franchise.checks_one_reviewer': 409,
  'franchise.application_not_editable': 409,
  'franchise.application_transition_invalid': 409,
  'franchise.application_final': 409,
  'franchise.application_not_in_due_diligence': 409,
  'franchise.check_recorded': 409,
  'franchise.checks_not_passed': 409,
  'franchise.application_incomplete': 422,
  'franchise.application_too_many_parts': 422,
  'franchise.country_unknown': 422,
};

/** SQLSTATE of a unique violation. */
const UNIQUE_VIOLATION = '23505';

function databaseFailure(
  error: unknown,
): { sqlState: string; prefix: string | undefined } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { sqlState: code, prefix: /^(franchise\.[a-z_]+):/.exec(current.message)?.[1] };
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a database refusal into a fixed problem; `uniqueCode` names the
 * conflict a unique violation means on this route. Anything else is
 * returned unchanged (a 500 without the database message).
 */
export function applicationProblem(error: unknown, uniqueCode?: string): unknown {
  if (error instanceof HttpException) return error;
  const failure = databaseFailure(error);
  if (failure === undefined) return error;
  if (failure.sqlState === UNIQUE_VIOLATION && uniqueCode !== undefined) {
    return new ConflictException({ code: uniqueCode });
  }
  const status = failure.prefix === undefined ? undefined : REFUSALS[failure.prefix];
  switch (status) {
    case 403:
      return new ForbiddenException({ code: failure.prefix });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code: failure.prefix });
    case 422:
      return new UnprocessableEntityException({ code: failure.prefix });
    default:
      return error;
  }
}

/** Runs `work`, mapping database refusals to fixed problems. */
export async function mapped<T>(work: () => Promise<T>, uniqueCode?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw applicationProblem(error, uniqueCode);
  }
}

/** The audit event of one application step: ids and codes only (D12). */
export function auditApplication(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly applicationId: string;
    readonly route: string;
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    // A read that decrypts owners' names is data access (SEC-07); a decision
    // is an admin action; every other step is API activity.
    category: input.action.endsWith('.read')
      ? 'data_access'
      : input.action.includes('.approved') || input.action.includes('.rejected')
        ? 'admin'
        : 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: 'franchise.application', id: input.applicationId, tenantId: input.tenantId },
    // The audit column takes the route template only, without the method.
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : iso(milliseconds);
}

/** The list line of an application. */
export function toSummary(row: ApplicationRow): FranchiseApplicationSummary {
  return {
    id: row.id,
    status: row.status,
    legalEntityName: row.legalEntityName,
    countryCode: row.countryCode,
    franchiseModel: row.franchiseModel,
    submittedAt: isoOrNull(row.submittedAtMs),
    createdAt: iso(row.createdAtMs),
  };
}

/**
 * The applicant's view, read in the same transaction: owners' names are
 * decrypted for `readerId` (metered per principal by the key store).
 */
export async function applicantView(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  row: ApplicationRow,
  readerId: string,
): Promise<FranchiseApplication> {
  const owners = await readOwners(tx, row.tenantId, row.id);
  const documents = await readDocuments(tx, row.tenantId, row.id);
  const decrypted: ApplicationOwner[] = [];
  for (const owner of owners) {
    const name = await keyStore.decrypt(
      { kind: 'person', id: readerId },
      storedCiphertext(row.dekId, owner.fullNameEnc),
    );
    decrypted.push({
      id: owner.id,
      fullName: name.toString('utf8'),
      ownershipBasisPoints: owner.ownershipBasisPoints,
      isApplicant: owner.isApplicant,
    });
  }
  return {
    id: row.id,
    status: row.status,
    franchiseModel: row.franchiseModel,
    legalEntityName: row.legalEntityName,
    registrationNumber: row.registrationNumber,
    countryCode: row.countryCode,
    city: row.city,
    owners: decrypted,
    documents: documents.map((document) => ({
      id: document.id,
      kind: document.kind,
      fileId: document.fileId,
      attachedAt: iso(document.attachedAtMs),
    })),
    submittedAt: isoOrNull(row.submittedAtMs),
    decidedAt: isoOrNull(row.decidedAtMs),
    createdAt: iso(row.createdAtMs),
    updatedAt: iso(row.updatedAtMs),
  };
}

/**
 * HQ's view: the applicant's view plus the review (deciders, checks, created
 * tenant). Documents show their kind and file id only.
 * TODO(M1-12): HQ downloads of applicant documents wait for the nosniff
 * response-header policy (owner decision 2026-12-21, task 6 (f); accepted
 * again 2026-12-22): no route serves a file to anyone but its uploader before it.
 */
export async function reviewView(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  row: ApplicationRow,
  readerId: string,
): Promise<FranchiseApplicationReview> {
  const base = await applicantView(tx, keyStore, row, readerId);
  const checks = await readChecks(tx, row.tenantId, row.id);
  return {
    ...base,
    applicantPersonId: row.applicantPersonId,
    proposedType: row.proposedType,
    decidedBy: row.decidedBy,
    decisionReasonCode: row.decisionReasonCode,
    createdTenantId: row.createdTenantId,
    checks: checks.map((check) => ({
      id: check.id,
      checkType: check.checkType,
      status: check.status,
      openedBy: check.openedBy,
      reviewerPersonId: check.reviewerPersonId,
      outcomeReasonCode: check.outcomeReasonCode,
      evidenceFileId: check.evidenceFileId,
      decidedAt: isoOrNull(check.decidedAtMs),
    })),
  };
}
