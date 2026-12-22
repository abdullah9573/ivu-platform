import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  ApproveFranchiseApplicationRequest,
  DueDiligenceCheckType,
  FranchiseApplicationReview,
  FranchiseApplicationStatus,
  FranchiseApplicationSummary,
  RecordDueDiligenceCheckRequest,
  RejectFranchiseApplicationRequest,
} from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readFileFacts } from '../../../files/index.js';
import {
  FranchiseTenantRefusedError,
  createFranchiseTenant,
  isKnownTimezone,
} from '../../../tenancy/index.js';
import {
  DUE_DILIGENCE_CHECK_TYPES,
  decisionBlocker,
  recordBlocker,
} from '../domain/application-rules.js';
import {
  listApplications,
  openChecks,
  readApplication,
  readChecks,
  recordCheck,
  setApplicationStatus,
  setCreatedTenant,
  type ApplicationRow,
} from '../infrastructure/application-store.js';
import { auditApplication, mapped, reviewView, toSummary } from './application-common.js';

// HQ's side of a franchise application (Milestone 1 task 19; FMS-05,
// FMS-08; database design D3, D9, D13; decision log 2026-12-22).
//
// HQ reviewers and deciders act in their own tenant scope on app_api, where
// HQ is (their HQ membership). The route rules (OpenFGA, on the fixed HQ
// object) decide who may read, record a check or decide; the database
// triggers decide what may change: one step at a time, never by the
// applicant, all four checks passed before approval, and the decider never a
// reviewer of the application (approver != reviewer). Drafts are invisible
// to HQ (the applicant's unsent work).
//
// Approval is three transactions, each in one module schema (D9): the
// approval itself (franchise, idempotent), the franchise tenant
// (core.create_franchise_tenant(), which reads the approved row and returns
// the existing tenant on a retry, so one application never makes two
// tenants), and the created tenant id on the application (franchise). If a
// later step fails, the approval route resumes it: an approved application
// without its tenant is completed by the next approval call.

/** The signed-in HQ staff member and their server-side scope. */
export interface ReviewCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every HQ write needs from the request, all from the server side. */
export interface ReviewWrite {
  readonly caller: ReviewCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the application as it now stands. */
export interface ReviewOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly application: FranchiseApplicationReview;
}

/** The HQ scope only; a caller without HQ in their scope sees nothing (404). */
function hqContext(caller: ReviewCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: [HQ_TENANT_ID], personId: caller.personId, scopeAll: false };
}

async function visibleApplication(
  tx: ContextTransaction,
  applicationId: string,
  lock = false,
): Promise<ApplicationRow> {
  const row = await readApplication(tx, HQ_TENANT_ID, applicationId, lock);
  if (row === undefined) throw new NotFoundException();
  return row;
}

/**
 * One application as HQ sees it (never a draft), or 404. The read decrypts
 * the owners' names, so it is audited (`data_access`, ids only, SEC-07)
 * when `route` is given: the route's read, not the re-read after a write.
 */
export async function readReview(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ReviewCaller,
  applicationId: string,
  route?: string,
): Promise<FranchiseApplicationReview> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const row = await visibleApplication(tx, applicationId);
    if (route !== undefined) {
      await auditApplication(tx, {
        tenantId: HQ_TENANT_ID,
        personId: caller.personId,
        action: 'franchise.application.read',
        applicationId,
        route,
      });
    }
    return reviewView(tx, keyStore, row, caller.personId);
  });
}

/** The HQ queue: a page of submitted and later applications, oldest first (`limit + 1` read). */
export async function listQueue(
  db: Database,
  caller: ReviewCaller,
  query: {
    readonly limit: number;
    readonly afterId?: string;
    readonly status?: FranchiseApplicationStatus;
  },
): Promise<FranchiseApplicationSummary[]> {
  const rows = await withTransactionContext(db, hqContext(caller), (tx) =>
    listApplications(tx, {
      tenantId: HQ_TENANT_ID,
      limit: query.limit + 1,
      ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
      ...(query.status === undefined ? {} : { status: query.status }),
    }),
  );
  return rows.map(toSummary);
}

async function respond(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: ReviewCaller,
  outcome: IdempotentOutcome<string>,
): Promise<ReviewOutcome> {
  const applicationId = outcome.result.resourceId;
  if (applicationId === null) throw new Error('franchise.result_invalid');
  return { outcome, application: await readReview(db, keyStore, caller, applicationId) };
}

function written(applicationId: string) {
  return {
    result: { statusCode: 200, resourceType: 'franchise.application', resourceId: applicationId },
    value: applicationId,
  };
}

/** Opens due diligence: the application moves on and its four checks start pending. */
export async function startDueDiligence(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ReviewWrite,
  applicationId: string,
): Promise<ReviewOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      hqContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await visibleApplication(tx, applicationId, true);
        await setApplicationStatus(tx, HQ_TENANT_ID, applicationId, { to: 'due_diligence' });
        await openChecks(
          tx,
          HQ_TENANT_ID,
          applicationId,
          caller.personId,
          DUE_DILIGENCE_CHECK_TYPES,
        );
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.due_diligence_started',
          applicationId,
          route: write.idempotency.route,
        });
        return written(applicationId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/**
 * Records one check's outcome, once. Evidence, when given, is a checked
 * (`available`) file the reviewer uploaded with purpose
 * `franchise.due_diligence` (task 6: malware scan included).
 */
export async function recordDueDiligenceCheck(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ReviewWrite,
  applicationId: string,
  checkType: DueDiligenceCheckType,
  body: RecordDueDiligenceCheckRequest,
): Promise<ReviewOutcome> {
  const { caller } = write;
  const context = hqContext(caller);
  if (body.evidenceFileId !== undefined) {
    const facts = await readFileFacts(db, context, HQ_TENANT_ID, [body.evidenceFileId]);
    const file = facts.get(body.evidenceFileId);
    if (
      file === undefined ||
      file.purpose !== 'franchise.due_diligence' ||
      file.uploadedBy !== caller.personId ||
      file.status !== 'available'
    ) {
      throw new UnprocessableEntityException({ code: 'franchise.evidence_not_checked' });
    }
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        // The application row lock serialises the check writes of one
        // application, so the reviewer rule below reads every committed
        // check (commit security review of PR #72).
        const row = await visibleApplication(tx, applicationId, true);
        if (row.status !== 'due_diligence') {
          throw new ConflictException({ code: 'franchise.application_not_in_due_diligence' });
        }
        // A precise answer first; the trigger holds the same rule.
        const blocker = recordBlocker(
          await readChecks(tx, HQ_TENANT_ID, applicationId),
          checkType,
          caller.personId,
        );
        if (blocker !== null) throw new ForbiddenException({ code: blocker });
        const recorded = await recordCheck(tx, {
          tenantId: HQ_TENANT_ID,
          applicationId,
          checkType,
          outcome: body.outcome,
          reviewerPersonId: caller.personId,
          reasonCode: body.reasonCode,
          evidenceFileId: body.evidenceFileId ?? null,
        });
        if (recorded === undefined) {
          throw new ConflictException({ code: 'franchise.check_recorded' });
        }
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: `franchise.due_diligence.${body.outcome}`,
          applicationId,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
        });
        return written(applicationId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/**
 * Approves an application in due diligence (all four checks passed, the
 * decider recorded none), then creates its franchise tenant (born
 * `approved`) and records the tenant on the application. An approved
 * application whose tenant is still missing is completed instead.
 */
export async function approveApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ReviewWrite,
  applicationId: string,
  body: ApproveFranchiseApplicationRequest,
): Promise<ReviewOutcome> {
  const { caller } = write;
  const context = hqContext(caller);
  if (!(await isKnownTimezone(db, context, body.timezone))) {
    throw new UnprocessableEntityException({ code: 'franchise.timezone_unknown' });
  }
  const current = await withTransactionContext(db, context, async (tx) => ({
    row: await visibleApplication(tx, applicationId),
    checks: await readChecks(tx, HQ_TENANT_ID, applicationId),
  }));
  // A precise answer before the write; the trigger holds the same rules.
  if (current.row.status === 'due_diligence') {
    const blocker = decisionBlocker(current.checks, caller.personId);
    if (
      blocker === 'franchise.decider_is_reviewer' ||
      blocker === 'franchise.decider_opened_review' ||
      blocker === 'franchise.check_same_reviewer'
    ) {
      throw new ForbiddenException({ code: blocker });
    }
    if (blocker !== null) throw new ConflictException({ code: blocker });
  }
  const resuming = current.row.status === 'approved' && current.row.createdTenantId === null;
  const outcome: IdempotentOutcome<string> = resuming
    ? { replayed: false, ...written(applicationId) }
    : await mapped(() =>
        executeIdempotent(
          db,
          context,
          { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
          async (tx) => {
            await visibleApplication(tx, applicationId, true);
            await setApplicationStatus(tx, HQ_TENANT_ID, applicationId, {
              to: 'approved',
              decidedBy: caller.personId,
              reasonCode: body.reasonCode,
            });
            await auditApplication(tx, {
              tenantId: HQ_TENANT_ID,
              personId: caller.personId,
              action: 'franchise.application.approved',
              applicationId,
              route: write.idempotency.route,
              reasonCode: body.reasonCode,
            });
            return written(applicationId);
          },
          { keySchema: 'franchise' },
        ),
      );
  // The tenant, in the caller's own scope (the parent, HQ, is in it).
  let tenantId: string;
  try {
    tenantId = await createFranchiseTenant(
      db,
      { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false },
      { applicationId, timezone: body.timezone },
    );
  } catch (error) {
    if (error instanceof FranchiseTenantRefusedError) {
      throw error.code === 'tenancy.permission_denied'
        ? new ForbiddenException({ code: error.code })
        : new ConflictException({ code: error.code });
    }
    throw error;
  }
  await mapped(() =>
    withTransactionContext(db, context, (tx) =>
      setCreatedTenant(tx, HQ_TENANT_ID, applicationId, tenantId),
    ),
  );
  return respond(db, keyStore, caller, outcome);
}

/** Rejects an application before a decision; the decider recorded no check. */
export async function rejectApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ReviewWrite,
  applicationId: string,
  body: RejectFranchiseApplicationRequest,
): Promise<ReviewOutcome> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      hqContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await visibleApplication(tx, applicationId, true);
        await setApplicationStatus(tx, HQ_TENANT_ID, applicationId, {
          to: 'rejected',
          decidedBy: caller.personId,
          reasonCode: body.reasonCode,
        });
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'franchise.application.rejected',
          applicationId,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
        });
        return written(applicationId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}
