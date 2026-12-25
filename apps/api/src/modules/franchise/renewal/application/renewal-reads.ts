import type {
  FranchiseRenewal,
  RemediationItem,
  RenewalAgreementVersion,
  RenewalCase,
  RenewalReminder,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  hqContext,
  isoOrNull,
  tenantStatusOf,
  type OnboardingCaller,
} from '../../onboarding/application/onboarding-common.js';
import { remediationOverdue } from '../domain/renewal-rules.js';

// The reads of a franchise's renewal (Milestone 1 task 50; FMS-10), shared
// by HQ's routes and the franchise's own (owner decision 2026-12-24). Each
// read runs in the caller's context; the database policies decide what the
// caller sees: HQ renewal managers in their scope, the franchise admin only
// its own franchise (`franchise.agreement.read`, checked again in the
// policies).

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A franchise's agreement version as the renewal reads it. */
export interface VersionRow extends Record<string, unknown> {
  id: string;
  agreement_id: string;
  version_no: number;
  effective_from: string;
  expires_on: string;
  renewal_notice_on: string;
  renewal_notice_days: number;
  franchise_type: string;
  sub_franchising_allowed: boolean;
  expired: boolean;
}

/** The franchise's current signed version (the gate's definition), or undefined. */
export async function readCurrentVersion(
  tx: ContextTransaction,
  tenantId: string,
): Promise<VersionRow | undefined> {
  const result = await tx.execute<VersionRow>(
    sql`SELECT v.id::text, v.agreement_id::text, v.version_no, v.effective_from::text,
               v.expires_on::text, v.renewal_notice_on::text, v.renewal_notice_days,
               v.franchise_type, v.sub_franchising_allowed, c.expired
          FROM franchise.current_agreement_version(${tenantId}::uuid) c
          JOIN franchise.agreement_versions v
            ON v.tenant_id = ${tenantId}::uuid AND v.id = c.version_id`,
  );
  return result.rows[0];
}

/** The version as the contract shows it. */
export function versionView(row: VersionRow): RenewalAgreementVersion {
  return {
    id: row.id,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    expiresOn: row.expires_on,
    renewalNoticeOn: row.renewal_notice_on,
    expired: row.expired,
  };
}

/** A renewal case row. */
export interface CaseRow extends Record<string, unknown> {
  id: string;
  agreement_version_id: string;
  status: RenewalCase['status'];
  opened_by: string | null;
  opened_at_ms: number;
  decided_by: string | null;
  decided_at_ms: number | null;
  decision_reason_code: string | null;
  funding_check_id: string | null;
  renewal_version_id: string | null;
  row_version: number;
}

/** The case columns every case read selects. */
export const CASE_COLUMNS = sql`c.id::text, c.agreement_version_id::text, c.status, c.opened_by::text,
  (extract(epoch FROM c.opened_at) * 1000)::float8 AS opened_at_ms, c.decided_by::text,
  (extract(epoch FROM c.decided_at) * 1000)::float8 AS decided_at_ms, c.decision_reason_code,
  c.funding_check_id::text, c.renewal_version_id::text, c.row_version`;

interface ItemRow extends Record<string, unknown> {
  id: string;
  category: RemediationItem['category'];
  description: string;
  owner_person_id: string;
  assigned_to: RemediationItem['assignedTo'];
  due_on: string;
  status: RemediationItem['status'];
  escalated_at_ms: number | null;
  closed_by: string | null;
  closed_at_ms: number | null;
  close_evidence_id: string | null;
  created_by: string;
  created_at_ms: number;
  row_version: number;
}

interface EvidenceRow extends Record<string, unknown> {
  id: string;
  item_id: string;
  file_id: string;
  submitted_by: string;
  submitted_at_ms: number;
}

async function readItems(
  tx: ContextTransaction,
  tenantId: string,
  caseId: string,
): Promise<RemediationItem[]> {
  const items = await tx.execute<ItemRow>(
    sql`SELECT i.id::text, i.category, i.description, i.owner_person_id::text, i.assigned_to,
               i.due_on::text,
               i.status, (extract(epoch FROM i.escalated_at) * 1000)::float8 AS escalated_at_ms,
               i.closed_by::text, (extract(epoch FROM i.closed_at) * 1000)::float8 AS closed_at_ms,
               i.close_evidence_id::text, i.created_by::text,
               (extract(epoch FROM i.created_at) * 1000)::float8 AS created_at_ms, i.row_version
          FROM franchise.remediation_items i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.case_id = ${caseId}::uuid
         ORDER BY i.due_on, i.id`,
  );
  const evidence = await tx.execute<EvidenceRow>(
    sql`SELECT e.id::text, e.item_id::text, e.file_id::text, e.submitted_by::text,
               (extract(epoch FROM e.submitted_at) * 1000)::float8 AS submitted_at_ms
          FROM franchise.remediation_evidence e
          JOIN franchise.remediation_items i ON i.tenant_id = e.tenant_id AND i.id = e.item_id
         WHERE e.tenant_id = ${tenantId}::uuid AND i.case_id = ${caseId}::uuid
         ORDER BY e.submitted_at DESC, e.id DESC`,
  );
  const day = today();
  return items.rows.map((row) => ({
    id: row.id,
    category: row.category,
    description: row.description,
    ownerPersonId: row.owner_person_id,
    assignedTo: row.assigned_to,
    dueOn: row.due_on,
    status: row.status,
    overdue: remediationOverdue(row.due_on, row.status, day),
    escalatedAt: isoOrNull(row.escalated_at_ms),
    closedBy: row.closed_by,
    closedAt: isoOrNull(row.closed_at_ms),
    closeEvidenceId: row.close_evidence_id,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at_ms).toISOString(),
    rowVersion: row.row_version,
    evidence: evidence.rows
      .filter((entry) => entry.item_id === row.id)
      .map((entry) => ({
        id: entry.id,
        fileId: entry.file_id,
        submittedBy: entry.submitted_by,
        submittedAt: new Date(entry.submitted_at_ms).toISOString(),
      })),
  }));
}

/** The franchise's latest renewal case with its items, or null. */
export async function readLatestCase(
  tx: ContextTransaction,
  tenantId: string,
): Promise<RenewalCase | null> {
  const result = await tx.execute<CaseRow>(
    sql`SELECT ${CASE_COLUMNS} FROM franchise.renewal_cases c
         WHERE c.tenant_id = ${tenantId}::uuid
         ORDER BY c.opened_at DESC, c.id DESC
         LIMIT 1`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    agreementVersionId: row.agreement_version_id,
    status: row.status,
    openedBy: row.opened_by,
    openedAt: new Date(row.opened_at_ms).toISOString(),
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at_ms),
    decisionReasonCode: row.decision_reason_code,
    fundingCheckId: row.funding_check_id,
    renewalVersionId: row.renewal_version_id,
    rowVersion: row.row_version,
    items: await readItems(tx, tenantId, row.id),
  };
}

/** The reminders sent for one agreement version. */
export async function readReminders(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<RenewalReminder[]> {
  const result = await tx.execute<{
    id: string;
    agreement_version_id: string;
    milestone: RenewalReminder['milestone'];
    due_on: string;
    created_at_ms: number;
  }>(
    sql`SELECT m.id::text, m.agreement_version_id::text, m.milestone, m.due_on::text,
               (extract(epoch FROM m.created_at) * 1000)::float8 AS created_at_ms
          FROM franchise.renewal_reminders m
         WHERE m.tenant_id = ${tenantId}::uuid AND m.agreement_version_id = ${versionId}::uuid
         ORDER BY m.due_on, m.id`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    agreementVersionId: row.agreement_version_id,
    milestone: row.milestone,
    dueOn: row.due_on,
    sentAt: new Date(row.created_at_ms).toISOString(),
  }));
}

/**
 * A franchise's renewal in `context`: the current version, the latest case
 * and its reminders. HQ reads it in its own scope (hqContext), the franchise
 * in its narrowed one; the policies decide what each may see.
 */
export async function readRenewalView(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<FranchiseRenewal> {
  const tenantStatus = await tenantStatusOf(db, context, tenantId);
  return withTransactionContext(db, context, async (tx) => {
    const current = await readCurrentVersion(tx, tenantId);
    return {
      tenantId,
      tenantStatus,
      currentVersion: current === undefined ? null : versionView(current),
      case: await readLatestCase(tx, tenantId),
      reminders: current === undefined ? [] : await readReminders(tx, tenantId, current.id),
    };
  });
}

/** HQ's view of a franchise's renewal: the current version, the latest case and its reminders. */
export async function readFranchiseRenewal(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<FranchiseRenewal> {
  return readRenewalView(db, hqContext(caller, tenantId), tenantId);
}
