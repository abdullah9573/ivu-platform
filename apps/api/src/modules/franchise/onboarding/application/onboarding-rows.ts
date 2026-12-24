import type {
  FundingCheck,
  FundingRecheck,
  OnboardingTask,
  OnboardingTaskCode,
  TeachOutPlan,
  TenantDomain,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import {
  ONBOARDING_TASK_CODES,
  verificationRecordName,
  verificationRecordValue,
} from '../domain/onboarding-rules.js';
import { isoOrNull } from './onboarding-common.js';

// The onboarding rows of one franchise as the API reads them (Milestone 1
// task 21): checklist entries, domains, funding checks, plans and re-checks.

interface TaskRow extends Record<string, unknown> {
  code: OnboardingTaskCode;
  status: OnboardingTask['status'];
  evidence_file_id: string | null;
  reason_code: string | null;
  recorded_by: string;
  recorded_at_ms: number;
}

/** The latest entry of every checklist item; an item without one is open. */
export async function readTasks(
  tx: ContextTransaction,
  tenantId: string,
): Promise<OnboardingTask[]> {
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

/** The franchise's domains with their TXT records, oldest first. */
export async function readDomains(
  tx: ContextTransaction,
  tenantId: string,
): Promise<TenantDomain[]> {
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

function toFundingCheck(row: FundingRow): FundingCheck {
  return {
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
  };
}

/** The franchise's funding checks, newest first, or just `checkId`. */
export async function readFundingChecks(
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
  return result.rows.map(toFundingCheck);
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

/** The franchise's plans, newest first, each with its checks; or `lock`, locked. */
export async function readPlans(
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

/** The franchise's latest re-checks with the decided check that answered each. */
export async function readOpenRechecks(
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
