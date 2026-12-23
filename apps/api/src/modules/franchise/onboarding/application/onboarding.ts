import { randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  AddTenantDomainRequest,
  ApproveTeachOutPlanRequest,
  CreateTeachOutPlanRequest,
  DecideFundingCheckRequest,
  FundingCheck,
  FundingRecheck,
  Onboarding,
  OnboardingTask,
  OnboardingTaskCode,
  RecordOnboardingTaskRequest,
  SubmitFundingCheckRequest,
  TeachOutPlan,
  TenantDomain,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { currentStaffMembershipIds } from '../../../identity/index.js';
import type { DomainVerifier } from '../domain/domain-verifier.js';
import {
  ONBOARDING_TASK_CODES,
  fundingOutcome,
  taskEntryProblem,
  txtProvesControl,
  verificationRecordName,
  verificationRecordValue,
} from '../domain/onboarding-rules.js';
import {
  assertCheckedFile,
  assertTenantStatus,
  auditStep,
  countryBlocker,
  franchiseBlockers,
  hqContext,
  isUuid,
  isoOrNull,
  mapped,
  tenantStatusOf,
  type OnboardingCaller,
  type OnboardingWrite,
} from './onboarding-common.js';

// Franchise onboarding (Milestone 1 task 21; FMS-07, REG-06, HEF-12;
// milestone Decisions 18, 30, 37 and 44; decision log 2026-12-22).
//
// HQ staff (the route checks `franchise.lifecycle.activate`, or
// `franchise.funding.check` for HQ finance checking funding evidence, owner
// decision 2026-12-23) act in their own tenant scope on app_api: it holds
// HQ and, by the franchise_director or hq_finance_approver role's
// inheritance, every franchise below it. The database decides what may
// change (migrations 20261223100200, 20261223100300 and 20261223180100):
// only callers whose scope holds HQ write, checklist entries are
// append-only, a domain is verified or revoked once, a teach-out plan's
// content never changes and its preparer never approves it, a funding check
// is decided once by HQ finance, never its submitter, and its outcome
// follows from the amounts. Each step is
// one transaction with its idempotency key and audit event, so a failed
// step leaves nothing behind (FMS-07 "failed onboarding rolls back
// provisioning"); checks that read other modules run first, each in its own
// transaction (D9).

/** A write's outcome and the onboarding as it now stands. */
export interface OnboardingOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly onboarding: Onboarding;
}

/** Statuses in which the checklist takes entries. */
const CHECKLIST_STATUSES = ['onboarding'] as const;
/** Statuses in which domains are added, verified or revoked. */
const DOMAIN_STATUSES = ['contracted', 'onboarding', 'active', 'suspended'] as const;
/** Statuses in which teach-out plans and funding are worked on (re-checks and renewal after go-live). */
const TEACH_OUT_STATUSES = ['contracted', 'onboarding', 'active', 'suspended'] as const;

function written(resourceType: string, id: string, statusCode = 200) {
  return { result: { statusCode, resourceType, resourceId: id }, value: id };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface TaskRow extends Record<string, unknown> {
  code: OnboardingTaskCode;
  status: OnboardingTask['status'];
  evidence_file_id: string | null;
  reason_code: string | null;
  recorded_by: string;
  recorded_at_ms: number;
}

async function readTasks(tx: ContextTransaction, tenantId: string): Promise<OnboardingTask[]> {
  const result = await tx.execute<TaskRow>(
    sql`SELECT DISTINCT ON (t.code) t.code, t.status, t.evidence_file_id::text, t.reason_code,
               t.recorded_by::text, (extract(epoch FROM t.recorded_at) * 1000)::float8 AS recorded_at_ms
          FROM franchise.onboarding_tasks t
         WHERE t.tenant_id = ${tenantId}::uuid
         ORDER BY t.code, t.recorded_at DESC, t.id DESC`,
  );
  const latest = new Map(result.rows.map((row) => [row.code, row]));
  return ONBOARDING_TASK_CODES.map((code) => {
    const row = latest.get(code);
    return row === undefined
      ? {
          code,
          status: 'open',
          evidenceFileId: null,
          reasonCode: null,
          recordedBy: null,
          recordedAt: null,
        }
      : {
          code,
          status: row.status,
          evidenceFileId: row.evidence_file_id,
          reasonCode: row.reason_code,
          recordedBy: row.recorded_by,
          recordedAt: new Date(row.recorded_at_ms).toISOString(),
        };
  });
}

interface DomainRow extends Record<string, unknown> {
  id: string;
  domain: string;
  status: TenantDomain['status'];
  verification_token: string;
  added_by: string;
  verified_by: string | null;
  verified_at_ms: number | null;
  revoked_at_ms: number | null;
  row_version: number;
}

async function readDomains(tx: ContextTransaction, tenantId: string): Promise<TenantDomain[]> {
  const result = await tx.execute<DomainRow>(
    sql`SELECT d.id::text, d.domain, d.status, d.verification_token, d.added_by::text,
               d.verified_by::text,
               (extract(epoch FROM d.verified_at) * 1000)::float8 AS verified_at_ms,
               (extract(epoch FROM d.revoked_at) * 1000)::float8 AS revoked_at_ms, d.row_version
          FROM franchise.tenant_domains d
         WHERE d.tenant_id = ${tenantId}::uuid
         ORDER BY d.created_at, d.id`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    domain: row.domain,
    status: row.status,
    txtRecordName: verificationRecordName(row.domain),
    txtRecordValue: verificationRecordValue(row.verification_token),
    addedBy: row.added_by,
    verifiedBy: row.verified_by,
    verifiedAt: isoOrNull(row.verified_at_ms),
    revokedAt: isoOrNull(row.revoked_at_ms),
    rowVersion: row.row_version,
  }));
}

interface FundingRow extends Record<string, unknown> {
  id: string;
  plan_id: string;
  reason: FundingCheck['reason'];
  recheck_id: string | null;
  instrument: FundingCheck['instrument'];
  currency: string;
  amount_minor: string;
  term_cost_minor: string;
  delivery_cost_6m_minor: string;
  required_minor: string;
  evidence_file_id: string;
  enrolled_count: number;
  status: FundingCheck['status'];
  submitted_by: string;
  submitted_at_ms: number;
  checked_by: string | null;
  checked_at_ms: number | null;
  checked_on: string | null;
  row_version: number;
}

async function readFundingChecks(
  tx: ContextTransaction,
  tenantId: string,
  checkId?: string,
): Promise<FundingCheck[]> {
  // bigint money as text, never a JavaScript number (02 D5).
  const result = await tx.execute<FundingRow>(
    sql`SELECT f.id::text, f.plan_id::text, f.reason, f.recheck_id::text, f.instrument, f.currency,
               f.amount_minor::text, f.term_cost_minor::text, f.delivery_cost_6m_minor::text,
               f.required_minor::text, f.evidence_file_id::text, f.enrolled_count, f.status,
               f.submitted_by::text,
               (extract(epoch FROM f.submitted_at) * 1000)::float8 AS submitted_at_ms,
               f.checked_by::text,
               (extract(epoch FROM f.checked_at) * 1000)::float8 AS checked_at_ms,
               f.checked_on::text, f.row_version
          FROM franchise.teach_out_funding_checks f
         WHERE f.tenant_id = ${tenantId}::uuid
           AND (${checkId ?? null}::uuid IS NULL OR f.id = ${checkId ?? null}::uuid)
         ORDER BY f.submitted_at DESC, f.id DESC`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    planId: row.plan_id,
    reason: row.reason,
    recheckId: row.recheck_id,
    instrument: row.instrument,
    currency: row.currency,
    amountMinor: row.amount_minor,
    termCostMinor: row.term_cost_minor,
    deliveryCostSixMonthsMinor: row.delivery_cost_6m_minor,
    requiredMinor: row.required_minor,
    evidenceFileId: row.evidence_file_id,
    enrolledCount: row.enrolled_count,
    status: row.status,
    submittedBy: row.submitted_by,
    submittedAt: new Date(row.submitted_at_ms).toISOString(),
    checkedBy: row.checked_by,
    checkedAt: isoOrNull(row.checked_at_ms),
    checkedOn: row.checked_on,
    rowVersion: row.row_version,
  }));
}

interface PlanRow extends Record<string, unknown> {
  id: string;
  version_no: number;
  successor_tenant_id: string;
  plan_file_id: string;
  status: TeachOutPlan['status'];
  prepared_by: string;
  approved_by: string | null;
  approved_at_ms: number | null;
  row_version: number;
  created_at_ms: number;
}

async function readPlans(
  tx: ContextTransaction,
  tenantId: string,
  fundingChecks: readonly FundingCheck[],
  lock?: string,
): Promise<TeachOutPlan[]> {
  const result = await tx.execute<PlanRow>(
    lock === undefined
      ? sql`SELECT p.id::text, p.version_no, p.successor_tenant_id::text, p.plan_file_id::text,
                   p.status, p.prepared_by::text, p.approved_by::text,
                   (extract(epoch FROM p.approved_at) * 1000)::float8 AS approved_at_ms,
                   p.row_version, (extract(epoch FROM p.created_at) * 1000)::float8 AS created_at_ms
              FROM franchise.teach_out_plans p
             WHERE p.tenant_id = ${tenantId}::uuid
             ORDER BY p.version_no DESC`
      : sql`SELECT p.id::text, p.version_no, p.successor_tenant_id::text, p.plan_file_id::text,
                   p.status, p.prepared_by::text, p.approved_by::text,
                   (extract(epoch FROM p.approved_at) * 1000)::float8 AS approved_at_ms,
                   p.row_version, (extract(epoch FROM p.created_at) * 1000)::float8 AS created_at_ms
              FROM franchise.teach_out_plans p
             WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${lock}::uuid
               FOR UPDATE`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    versionNo: row.version_no,
    successorTenantId: row.successor_tenant_id,
    planFileId: row.plan_file_id,
    status: row.status,
    preparedBy: row.prepared_by,
    approvedBy: row.approved_by,
    approvedAt: isoOrNull(row.approved_at_ms),
    rowVersion: row.row_version,
    createdAt: new Date(row.created_at_ms).toISOString(),
    fundingChecks: fundingChecks.filter((check) => check.planId === row.id),
  }));
}

async function readOpenRechecks(
  tx: ContextTransaction,
  tenantId: string,
): Promise<FundingRecheck[]> {
  const result = await tx.execute<{
    id: string;
    trigger: FundingRecheck['trigger'];
    enrolled_count: number | null;
    opened_at_ms: number;
    answered_by: string | null;
  }>(
    sql`SELECT r.id::text, r.trigger, r.enrolled_count,
               (extract(epoch FROM r.opened_at) * 1000)::float8 AS opened_at_ms,
               -- Answered by any decided check of the current plan since it
               -- opened (the same rule as franchise.teach_out_recheck_overdue()).
               (SELECT f.id::text FROM franchise.teach_out_funding_checks f
                  JOIN franchise.teach_out_plans p
                    ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
                 WHERE f.tenant_id = r.tenant_id AND p.status IN ('approved', 'active')
                   AND f.status <> 'submitted' AND f.submitted_at >= r.opened_at
                 ORDER BY f.checked_at DESC LIMIT 1) AS answered_by
          FROM franchise.teach_out_rechecks r
         WHERE r.tenant_id = ${tenantId}::uuid
         ORDER BY r.opened_at DESC
         LIMIT 50`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    trigger: row.trigger,
    enrolledCount: row.enrolled_count,
    openedAt: new Date(row.opened_at_ms).toISOString(),
    answeredBy: row.answered_by,
  }));
}

/**
 * The franchise's onboarding as it stands: the checklist (missing items
 * open), the domains, the plans with their funding checks, whether the
 * teach-out is funded, the open re-checks and what activation still needs
 * (with the caller as the requester).
 */
export async function readOnboarding(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<Onboarding> {
  const context = hqContext(caller, tenantId);
  const tenantStatus = await tenantStatusOf(db, context, tenantId);
  const view = await withTransactionContext(db, context, async (tx) => {
    const fundingChecks = await readFundingChecks(tx, tenantId);
    const funded = await tx.execute<{ funded: boolean }>(
      sql`SELECT franchise.teach_out_funded(${tenantId}::uuid) AS funded`,
    );
    return {
      tasks: await readTasks(tx, tenantId),
      domains: await readDomains(tx, tenantId),
      teachOutPlans: await readPlans(tx, tenantId, fundingChecks),
      funded: funded.rows[0]?.funded === true,
      openRechecks: (await readOpenRechecks(tx, tenantId)).filter(
        (recheck) => recheck.answeredBy === null,
      ),
    };
  });
  const country = await countryBlocker(db, context, tenantId);
  const blockers = await franchiseBlockers(db, context, tenantId, 'active', caller.personId, null);
  return {
    tenantId,
    tenantStatus,
    ...view,
    activationBlockers: country === null ? blockers : [country, ...blockers],
  };
}

async function respond(
  db: Database,
  write: OnboardingWrite,
  outcome: IdempotentOutcome<string>,
): Promise<OnboardingOutcome> {
  return { outcome, onboarding: await readOnboarding(db, write.caller, write.tenantId) };
}

// ---------------------------------------------------------------------------
// The checklist (FMS-07)
// ---------------------------------------------------------------------------

/**
 * Checks that read another module before a checklist entry is recorded
 * (D9): staff identities need a current staff membership (task 3
 * invitations); staff training needs a current passed training check of
 * every current staff member (OPS-05).
 */
/**
 * Refuses unless the franchise has a current staff member and every current
 * staff member has a current passed training check (OPS-05): for the
 * `staff_training` item and again at activation (commit security review;
 * the database repeats it in franchise.lifecycle_blockers()).
 */
export async function assertEveryStaffTrained(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  code = 'franchise.onboarding_training_missing',
): Promise<void> {
  const memberships = await withTransactionContext(db, context, (tx) =>
    currentStaffMembershipIds(tx, tenantId),
  );
  const trained = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ membership_id: string }>(
      sql`SELECT s.membership_id::text FROM franchise.current_staff_checks(${tenantId}::uuid) s
           WHERE s.kind = 'training' AND s.outcome = 'passed'`,
    );
    return new Set(result.rows.map((row) => row.membership_id));
  });
  if (memberships.length === 0 || !memberships.every((id) => trained.has(id))) {
    throw new ConflictException({ code });
  }
}

async function assertTaskPreconditions(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  code: OnboardingTaskCode,
): Promise<void> {
  if (code === 'staff_training') {
    await assertEveryStaffTrained(db, context, tenantId);
    return;
  }
  if (code !== 'staff_identities') return;
  const memberships = await withTransactionContext(db, context, (tx) =>
    currentStaffMembershipIds(tx, tenantId),
  );
  if (memberships.length === 0) {
    throw new ConflictException({ code: 'franchise.onboarding_staff_missing' });
  }
}

/** Records a checklist entry: done, not applicable where allowed, or reopened. */
export async function recordOnboardingTask(
  db: Database,
  write: OnboardingWrite,
  code: OnboardingTaskCode,
  body: RecordOnboardingTaskRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const problem = taskEntryProblem({ code, ...body });
  if (problem !== null) throw new UnprocessableEntityException({ code: problem });
  await assertTenantStatus(db, context, tenantId, CHECKLIST_STATUSES);
  if (body.evidenceFileId !== undefined) {
    await assertCheckedFile(
      db,
      context,
      tenantId,
      body.evidenceFileId,
      'franchise.onboarding_evidence',
    );
  }
  if (body.status === 'done') await assertTaskPreconditions(db, context, tenantId, code);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, evidence_file_id,
                                                      reason_code, recorded_by)
              VALUES (${tenantId}::uuid, ${code}, ${body.status}, ${body.evidenceFileId ?? null}::uuid,
                      ${body.reasonCode ?? null}, ${caller.personId}::uuid)
              RETURNING id::text`,
        );
        const id = result.rows[0]!.id;
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.onboarding_task.recorded',
          targetType: 'franchise.onboarding_task',
          targetId: id,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
        });
        return written('franchise.onboarding_task', id, 201);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

// ---------------------------------------------------------------------------
// Authorized domains (FMS-07)
// ---------------------------------------------------------------------------

/**
 * Adds a domain, pending until its TXT record proves control. The token is
 * 32 random bytes, base64url; it is public once published in DNS.
 */
export async function addTenantDomain(
  db: Database,
  write: OnboardingWrite,
  body: AddTenantDomainRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertTenantStatus(db, context, tenantId, DOMAIN_STATUSES);
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          const token = randomBytes(32).toString('base64url');
          const result = await tx.execute<{ id: string }>(
            sql`INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, added_by)
                VALUES (${tenantId}::uuid, ${body.domain}, ${token}, ${caller.personId}::uuid)
                RETURNING id::text`,
          );
          const id = result.rows[0]!.id;
          await auditStep(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.tenant_domain.added',
            targetType: 'franchise.tenant_domain',
            targetId: id,
            route: write.idempotency.route,
          });
          return written('franchise.tenant_domain', id, 201);
        },
        { keySchema: 'franchise' },
      ),
    // Another franchise (or this one) already holds the domain.
    'franchise.domain_taken',
  );
  return respond(db, write, outcome);
}

async function lockDomain(
  tx: ContextTransaction,
  tenantId: string,
  domainId: string,
): Promise<{ domain: string; token: string; status: string }> {
  if (!isUuid(domainId)) throw new NotFoundException();
  const result = await tx.execute<{ domain: string; verification_token: string; status: string }>(
    sql`SELECT d.domain, d.verification_token, d.status FROM franchise.tenant_domains d
         WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return { domain: row.domain, token: row.verification_token, status: row.status };
}

/**
 * Verifies a pending domain: its `_ivu-verification` TXT record must carry
 * the token. The DNS lookup runs before the transaction (no outside call
 * inside the idempotent work); a replay returns the stored answer.
 */
export async function verifyTenantDomain(
  db: Database,
  verifier: DomainVerifier,
  write: OnboardingWrite,
  domainId: string,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertTenantStatus(db, context, tenantId, DOMAIN_STATUSES);
  const current = await withTransactionContext(db, context, async (tx) => {
    if (!isUuid(domainId)) throw new NotFoundException();
    const result = await tx.execute<{ domain: string; verification_token: string }>(
      sql`SELECT d.domain, d.verification_token FROM franchise.tenant_domains d
           WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new NotFoundException();
    return row;
  });
  const records = await mapped(() => verifier.txtRecords(verificationRecordName(current.domain)));
  const proven = txtProvesControl(records, current.verification_token);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const domain = await lockDomain(tx, tenantId, domainId);
        if (domain.status !== 'pending') {
          throw new ConflictException({ code: 'franchise.domain_transition_invalid' });
        }
        if (!proven) {
          throw new ConflictException({ code: 'franchise.domain_not_proven' });
        }
        await tx.execute(
          sql`UPDATE franchise.tenant_domains d
                 SET status = 'verified', verified_by = ${caller.personId}::uuid,
                     verified_at = pg_catalog.now(), row_version = d.row_version + 1,
                     updated_at = pg_catalog.now()
               WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`,
        );
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.tenant_domain.verified',
          targetType: 'franchise.tenant_domain',
          targetId: domainId,
          route: write.idempotency.route,
          admin: true,
        });
        return written('franchise.tenant_domain', domainId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

/** Revokes a pending or verified domain; it frees the name for another franchise. */
export async function revokeTenantDomain(
  db: Database,
  write: OnboardingWrite,
  domainId: string,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const domain = await lockDomain(tx, tenantId, domainId);
        if (domain.status === 'revoked') {
          throw new ConflictException({ code: 'franchise.domain_transition_invalid' });
        }
        await tx.execute(
          sql`UPDATE franchise.tenant_domains d
                 SET status = 'revoked', revoked_by = ${caller.personId}::uuid,
                     revoked_at = pg_catalog.now(), row_version = d.row_version + 1,
                     updated_at = pg_catalog.now()
               WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`,
        );
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.tenant_domain.revoked',
          targetType: 'franchise.tenant_domain',
          targetId: domainId,
          route: write.idempotency.route,
          admin: true,
        });
        return written('franchise.tenant_domain', domainId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

// ---------------------------------------------------------------------------
// Teach-out plans and funding (REG-06, HEF-12; Decisions 18, 37, 44)
// ---------------------------------------------------------------------------

/**
 * Prepares a new plan version from a checked plan document (purpose
 * `franchise.teach_out_plan`), with HQ as successor (Decisions 18). One
 * draft at a time; a plan's content never changes.
 */
export async function createTeachOutPlan(
  db: Database,
  write: OnboardingWrite,
  body: CreateTeachOutPlanRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertTenantStatus(db, context, tenantId, TEACH_OUT_STATUSES);
  await assertCheckedFile(db, context, tenantId, body.planFileId, 'franchise.teach_out_plan');
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          const result = await tx.execute<{ id: string }>(
            sql`INSERT INTO franchise.teach_out_plans (tenant_id, version_no, successor_tenant_id,
                                                       plan_file_id, prepared_by)
                SELECT ${tenantId}::uuid, COALESCE(pg_catalog.max(p.version_no), 0) + 1,
                       ${HQ_TENANT_ID}::uuid, ${body.planFileId}::uuid, ${caller.personId}::uuid
                  FROM franchise.teach_out_plans p WHERE p.tenant_id = ${tenantId}::uuid
                RETURNING id::text`,
          );
          const id = result.rows[0]!.id;
          await auditStep(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.teach_out_plan.created',
            targetType: 'franchise.teach_out_plan',
            targetId: id,
            route: write.idempotency.route,
          });
          return written('franchise.teach_out_plan', id, 201);
        },
        { keySchema: 'franchise' },
      ),
    // The one-draft index, or two preparers racing for the next number.
    'franchise.teach_out_draft_exists',
  );
  return respond(db, write, outcome);
}

async function lockPlan(
  tx: ContextTransaction,
  tenantId: string,
  planId: string,
): Promise<TeachOutPlan> {
  if (!isUuid(planId)) throw new NotFoundException();
  const plan = (await readPlans(tx, tenantId, [], planId))[0];
  if (plan === undefined) throw new NotFoundException();
  return plan;
}

/**
 * Approves a draft plan as a second HQ person (the preparer never does;
 * HEF-12, go-live gate (a)). An earlier approved plan is closed in the same
 * transaction: one current plan at a time.
 */
export async function approveTeachOutPlan(
  db: Database,
  write: OnboardingWrite,
  planId: string,
  body: ApproveTeachOutPlanRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const plan = await lockPlan(tx, tenantId, planId);
        if (plan.rowVersion !== body.rowVersion) {
          throw new ConflictException({ code: 'franchise.version_conflict' });
        }
        if (plan.status !== 'draft') {
          throw new ConflictException({ code: 'franchise.teach_out_plan_transition_invalid' });
        }
        await tx.execute(
          sql`UPDATE franchise.teach_out_plans p
                 SET status = 'closed', row_version = p.row_version + 1, updated_at = pg_catalog.now()
               WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'approved'`,
        );
        await tx.execute(
          sql`UPDATE franchise.teach_out_plans p
                 SET status = 'approved', approved_by = ${caller.personId}::uuid,
                     approved_at = pg_catalog.now(), row_version = p.row_version + 1,
                     updated_at = pg_catalog.now()
               WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${planId}::uuid`,
        );
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.teach_out_plan.approved',
          targetType: 'franchise.teach_out_plan',
          targetId: planId,
          route: write.idempotency.route,
          admin: true,
        });
        return written('franchise.teach_out_plan', planId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}

/** A bigint from a contract's string of digits (02 D5). */
function minorUnits(value: string): bigint {
  return BigInt(value);
}

/**
 * Submits the funding evidence of a plan (Decisions 37): the instrument, the
 * amount HQ holds, the two costs whose maximum is required, the enrolment
 * at submission and a checked bank letter or escrow statement (purpose
 * `franchise.teach_out_funding`). HQ finance decides it afterwards.
 */
export async function submitFundingCheck(
  db: Database,
  write: OnboardingWrite,
  planId: string,
  body: SubmitFundingCheckRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  if (
    minorUnits(body.amountMinor) <= 0n ||
    minorUnits(body.termCostMinor) < 0n ||
    minorUnits(body.deliveryCostSixMonthsMinor) < 0n
  ) {
    throw new UnprocessableEntityException({ code: 'franchise.funding_amount_invalid' });
  }
  await assertTenantStatus(db, context, tenantId, TEACH_OUT_STATUSES);
  await assertCheckedFile(
    db,
    context,
    tenantId,
    body.evidenceFileId,
    'franchise.teach_out_funding',
  );
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId, principalId: caller.personId },
        async (tx) => {
          await lockPlan(tx, tenantId, planId);
          const result = await tx.execute<{ id: string }>(
            sql`INSERT INTO franchise.teach_out_funding_checks (tenant_id, plan_id, reason, recheck_id,
                instrument, currency, amount_minor, term_cost_minor, delivery_cost_6m_minor,
                evidence_file_id, enrolled_count, submitted_by)
              VALUES (${tenantId}::uuid, ${planId}::uuid, ${body.reason},
                      ${body.recheckId ?? null}::uuid, ${body.instrument}, ${body.currency},
                      ${body.amountMinor}::bigint, ${body.termCostMinor}::bigint,
                      ${body.deliveryCostSixMonthsMinor}::bigint, ${body.evidenceFileId}::uuid,
                      ${body.enrolledCount}, ${caller.personId}::uuid)
              RETURNING id::text`,
          );
          const id = result.rows[0]!.id;
          await auditStep(tx, {
            tenantId,
            personId: caller.personId,
            action: 'franchise.teach_out_funding.submitted',
            targetType: 'franchise.teach_out_funding_check',
            targetId: id,
            route: write.idempotency.route,
            reasonCode: body.reason,
          });
          return written('franchise.teach_out_funding_check', id, 201);
        },
        { keySchema: 'franchise' },
      ),
    // One submission per plan waits for its check (commit security review).
    'franchise.funding_check_pending',
  );
  return respond(db, write, outcome);
}

/**
 * The HQ finance check of funding evidence (Decisions 37; the route and the
 * database check `franchise.funding.check`, owner decision 2026-12-23): a
 * confirmed check is sufficient when the amount covers the requirement and
 * a shortfall otherwise; rejected evidence funds nothing. The checker is
 * never the submitter. `funded` follows from the latest decided check.
 */
export async function decideFundingCheck(
  db: Database,
  write: OnboardingWrite,
  planId: string,
  checkId: string,
  body: DecideFundingCheckRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        if (!isUuid(checkId)) throw new NotFoundException();
        const locked = await tx.execute<{ id: string }>(
          sql`SELECT f.id::text FROM franchise.teach_out_funding_checks f
               WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${checkId}::uuid
                 AND f.plan_id = ${planId}::uuid
                 FOR UPDATE`,
        );
        if (locked.rows[0] === undefined) throw new NotFoundException();
        const check = (await readFundingChecks(tx, tenantId, checkId))[0]!;
        if (check.rowVersion !== body.rowVersion) {
          throw new ConflictException({ code: 'franchise.version_conflict' });
        }
        if (check.status !== 'submitted') {
          throw new ConflictException({ code: 'franchise.funding_check_decided' });
        }
        const status =
          body.verdict === 'evidence_rejected'
            ? 'evidence_rejected'
            : fundingOutcome(
                minorUnits(check.amountMinor),
                minorUnits(check.termCostMinor),
                minorUnits(check.deliveryCostSixMonthsMinor),
              );
        await tx.execute(
          sql`UPDATE franchise.teach_out_funding_checks f
                 SET status = ${status}, checked_by = ${caller.personId}::uuid,
                     checked_at = pg_catalog.now(), check_reason_code = ${body.reasonCode},
                     row_version = f.row_version + 1, updated_at = pg_catalog.now()
               WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${checkId}::uuid`,
        );
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: `franchise.teach_out_funding.${status}`,
          targetType: 'franchise.teach_out_funding_check',
          targetId: checkId,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
          admin: true,
        });
        return written('franchise.teach_out_funding_check', checkId);
      },
      { keySchema: 'franchise' },
    ),
  );
  return respond(db, write, outcome);
}
