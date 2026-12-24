import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  CreateRemediationItemRequest,
  DecideRemediationItemRequest,
  FranchiseRenewal,
  RemediationItem,
  RenewalAgreementVersion,
  RenewalCase,
  RenewalDecisionRequest,
  RenewalReminder,
  SubmitRemediationEvidenceRequest,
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
import { findActiveMembershipId } from '../../../identity/index.js';
import {
  assertCheckedFile,
  auditStep,
  hqContext,
  isUuid,
  isoOrNull,
  mapped,
  tenantStatusOf,
  type OnboardingCaller,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';
import { addDays, remediationOverdue, renewalTermProblem } from '../domain/renewal-rules.js';

// Franchise renewal and remediation (Milestone 1 task 50, go-live gate (e);
// SRS FMS-10 "notify owners before expiry, track remediation and renewal",
// FMS-06, FMS-08, HEF-12; milestone Decisions 37 and 44; decision log
// 2026-12-24).
//
// HQ renewal managers (the route checks `franchise.renewal.manage`, the
// franchise director's code, inherited down from HQ) act in their own tenant
// scope on app_api. The database decides what may change (migration
// 20261228900200), checking the code again: a case is opened for the
// current version of a live franchise and decided once; remediation items
// are recorded only on an open case, and their evidence is accepted by
// another person than its submitter; a renewal needs every item closed and
// a fresh funding check (the latest decided check of the current teach-out
// plan, sufficient, submitted for the renewal and checked since the case
// opened, Decisions 37 and 44). The renewal creates the next draft
// agreement version over the new term with the expiring version's
// programs, services and territory rights; task 20's signing (signed
// evidence, two HQ approvals) follows. Each step is one transaction with
// its idempotency key and audit event; checks that read other modules run
// first, each in its own transaction (D9). Nothing here touches a
// student's access or record (FMS-08, REG-06).

/** A write's outcome and the renewal as it now stands. */
export interface RenewalOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly renewal: FranchiseRenewal;
}

function written(resourceType: string, id: string, statusCode = 200) {
  return { result: { statusCode, resourceType, resourceId: id }, value: id };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface VersionRow extends Record<string, unknown> {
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
async function readCurrentVersion(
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

function versionView(row: VersionRow): RenewalAgreementVersion {
  return {
    id: row.id,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    expiresOn: row.expires_on,
    renewalNoticeOn: row.renewal_notice_on,
    expired: row.expired,
  };
}

interface CaseRow extends Record<string, unknown> {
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

const CASE_COLUMNS = sql`c.id::text, c.agreement_version_id::text, c.status, c.opened_by::text,
  (extract(epoch FROM c.opened_at) * 1000)::float8 AS opened_at_ms, c.decided_by::text,
  (extract(epoch FROM c.decided_at) * 1000)::float8 AS decided_at_ms, c.decision_reason_code,
  c.funding_check_id::text, c.renewal_version_id::text, c.row_version`;

interface ItemRow extends Record<string, unknown> {
  id: string;
  category: RemediationItem['category'];
  description: string;
  owner_person_id: string;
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
    sql`SELECT i.id::text, i.category, i.description, i.owner_person_id::text, i.due_on::text,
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

async function readLatestCase(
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

async function readReminders(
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

/** HQ's view of a franchise's renewal: the current version, the latest case and its reminders. */
export async function readFranchiseRenewal(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<FranchiseRenewal> {
  const context = hqContext(caller, tenantId);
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

async function respond(
  db: Database,
  write: OnboardingWrite,
  outcome: IdempotentOutcome<string>,
): Promise<RenewalOutcome> {
  return { outcome, renewal: await readFranchiseRenewal(db, write.caller, write.tenantId) };
}

function execute(
  db: Database,
  write: OnboardingWrite,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<ReturnType<typeof written>>,
  uniqueCode?: string,
): Promise<IdempotentOutcome<string>> {
  return mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
        work,
        { keySchema: 'franchise' },
      ),
    uniqueCode,
  );
}

/** Locks the franchise's open case, or refuses. */
async function lockOpenCase(tx: ContextTransaction, tenantId: string): Promise<CaseRow> {
  const result = await tx.execute<CaseRow>(
    sql`SELECT ${CASE_COLUMNS} FROM franchise.renewal_cases c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.status = 'open'
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new ConflictException({ code: 'franchise.renewal_case_missing' });
  return row;
}

// ---------------------------------------------------------------------------
// The case
// ---------------------------------------------------------------------------

/**
 * Opens the renewal case of the franchise's current version before its
 * first reminder (the reminder job opens it otherwise). One open case per
 * franchise; a live franchise only.
 */
export async function openRenewalCase(
  db: Database,
  write: OnboardingWrite,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await execute(
    db,
    write,
    context,
    async (tx) => {
      const current = await readCurrentVersion(tx, tenantId);
      if (current === undefined || current.expired) {
        throw new ConflictException({ code: 'franchise.renewal_version_not_current' });
      }
      const result = await tx.execute<{ id: string }>(
        sql`INSERT INTO franchise.renewal_cases (tenant_id, agreement_version_id, opened_by)
            VALUES (${tenantId}::uuid, ${current.id}::uuid, ${caller.personId}::uuid)
            RETURNING id::text`,
      );
      const id = result.rows[0]!.id;
      await auditStep(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.renewal_case.opened',
        targetType: 'franchise.renewal_case',
        targetId: id,
        route: write.idempotency.route,
      });
      return written('franchise.renewal_case', id, 201);
    },
    'franchise.renewal_case_exists',
  );
  return respond(db, write, outcome);
}

/**
 * Decides the open case once (step-up): `renew` creates the next draft
 * version over the new term with the expiring version's programs, services
 * and territory rights, and is refused while an item is open or without a
 * fresh funding check; `not_renew` lets the agreement lapse on its expiry.
 */
export async function decideRenewal(
  db: Database,
  write: OnboardingWrite,
  body: RenewalDecisionRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  if (body.decision === 'not_renew') {
    if (
      body.reasonCode === undefined ||
      body.effectiveFrom !== undefined ||
      body.expiresOn !== undefined ||
      body.renewalNoticeDays !== undefined
    ) {
      throw new UnprocessableEntityException({ code: 'franchise.renewal_decision_invalid' });
    }
  } else if (body.reasonCode !== undefined || body.expiresOn === undefined) {
    throw new UnprocessableEntityException({ code: 'franchise.renewal_decision_invalid' });
  }
  const outcome = await execute(
    db,
    write,
    context,
    async (tx) => {
      const open = await lockOpenCase(tx, tenantId);
      if (open.row_version !== body.rowVersion) {
        throw new ConflictException({ code: 'franchise.version_conflict' });
      }
      if (body.decision === 'not_renew') {
        await tx.execute(
          sql`UPDATE franchise.renewal_cases c
                 SET status = 'not_renewed', decided_by = ${caller.personId}::uuid,
                     decided_at = pg_catalog.now(), decision_reason_code = ${body.reasonCode!},
                     row_version = c.row_version + 1, updated_at = pg_catalog.now()
               WHERE c.tenant_id = ${tenantId}::uuid AND c.id = ${open.id}::uuid`,
        );
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.renewal.decided',
          targetType: 'franchise.renewal_case',
          targetId: open.id,
          route: write.idempotency.route,
          reasonCode: body.reasonCode!,
          admin: true,
        });
        return written('franchise.renewal_case', open.id);
      }
      // The version renewed is the current one: the case's, or an
      // amendment of the same agreement signed since the case opened, so
      // its terms are never lost (the database checks it again).
      const expiring = await readCurrentVersion(tx, tenantId);
      if (expiring === undefined || expiring.expired) {
        throw new ConflictException({ code: 'franchise.renewal_version_not_current' });
      }
      const term = {
        effectiveFrom: body.effectiveFrom ?? addDays(expiring.expires_on, 1),
        expiresOn: body.expiresOn!,
        renewalNoticeDays: body.renewalNoticeDays ?? expiring.renewal_notice_days,
      };
      const problem = renewalTermProblem(
        { effectiveFrom: expiring.effective_from, expiresOn: expiring.expires_on },
        term,
      );
      if (problem !== null) throw new UnprocessableEntityException({ code: problem });
      // The fresh funding check the database checks again: the latest
      // decided check of the current plan (Decisions 37, 44).
      const funding = await tx.execute<{ id: string }>(
        sql`SELECT f.id::text FROM franchise.teach_out_funding_checks f
              JOIN franchise.teach_out_plans p ON p.tenant_id = f.tenant_id AND p.id = f.plan_id
             WHERE f.tenant_id = ${tenantId}::uuid AND p.status IN ('approved', 'active')
               AND f.status IN ('sufficient', 'shortfall', 'evidence_rejected')
             ORDER BY f.submitted_at DESC, f.id DESC
             LIMIT 1`,
      );
      const fundingCheckId = funding.rows[0]?.id;
      if (fundingCheckId === undefined) {
        throw new ConflictException({ code: 'franchise.renewal_funding_not_fresh' });
      }
      const created = await tx.execute<{ id: string }>(
        sql`INSERT INTO franchise.agreement_versions (tenant_id, agreement_id, version_no,
              franchise_type, effective_from, expires_on, renewal_notice_days,
              sub_franchising_allowed, prepared_by)
            SELECT ${tenantId}::uuid, ${expiring.agreement_id}::uuid,
                   pg_catalog.max(v.version_no) + 1, ${expiring.franchise_type},
                   ${term.effectiveFrom}::date, ${term.expiresOn}::date,
                   ${term.renewalNoticeDays}::int, ${expiring.sub_franchising_allowed},
                   ${caller.personId}::uuid
              FROM franchise.agreement_versions v
             WHERE v.tenant_id = ${tenantId}::uuid AND v.agreement_id = ${expiring.agreement_id}::uuid
            RETURNING id::text`,
      );
      const versionId = created.rows[0]!.id;
      await tx.execute(
        sql`INSERT INTO franchise.agreement_programs (tenant_id, agreement_version_id, program_id,
              capacity)
            SELECT p.tenant_id, ${versionId}::uuid, p.program_id, p.capacity
              FROM franchise.agreement_programs p
             WHERE p.tenant_id = ${tenantId}::uuid
               AND p.agreement_version_id = ${expiring.id}::uuid`,
      );
      await tx.execute(
        sql`INSERT INTO franchise.agreement_services (tenant_id, agreement_version_id, service_code)
            SELECT s.tenant_id, ${versionId}::uuid, s.service_code
              FROM franchise.agreement_services s
             WHERE s.tenant_id = ${tenantId}::uuid
               AND s.agreement_version_id = ${expiring.id}::uuid`,
      );
      // The rights that ran to the end of the expiring term continue over
      // the new one (FMS-03: the overlap trigger checks each again).
      await tx.execute(
        sql`INSERT INTO franchise.territory_rights (tenant_id, agreement_version_id, territory_id,
              exclusivity, online_recruitment_rule, valid_from, valid_to, created_by)
            SELECT r.tenant_id, ${versionId}::uuid, r.territory_id, r.exclusivity,
                   r.online_recruitment_rule,
                   ${term.effectiveFrom}::date::timestamp AT TIME ZONE 'UTC',
                   (${term.expiresOn}::date + 1)::timestamp AT TIME ZONE 'UTC',
                   ${caller.personId}::uuid
              FROM franchise.territory_rights r
             WHERE r.tenant_id = ${tenantId}::uuid
               AND r.agreement_version_id = ${expiring.id}::uuid
               AND r.valid_to >= (${expiring.expires_on}::date + 1)::timestamp AT TIME ZONE 'UTC'`,
      );
      await tx.execute(
        sql`UPDATE franchise.renewal_cases c
               SET status = 'renewed', decided_by = ${caller.personId}::uuid,
                   decided_at = pg_catalog.now(), decision_reason_code = 'renewal_approved',
                   funding_check_id = ${fundingCheckId}::uuid,
                   renewal_version_id = ${versionId}::uuid,
                   row_version = c.row_version + 1, updated_at = pg_catalog.now()
             WHERE c.tenant_id = ${tenantId}::uuid AND c.id = ${open.id}::uuid`,
      );
      await auditStep(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.agreement_version.created',
        targetType: 'franchise.agreement_version',
        targetId: versionId,
        route: write.idempotency.route,
        reasonCode: 'renewal',
      });
      await auditStep(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.renewal.decided',
        targetType: 'franchise.renewal_case',
        targetId: open.id,
        route: write.idempotency.route,
        reasonCode: 'renewal_approved',
        admin: true,
      });
      return written('franchise.renewal_case', open.id);
    },
    // One draft per agreement (task 20): withdraw a waiting draft first.
    'franchise.agreement_draft_exists',
  );
  return respond(db, write, outcome);
}

// ---------------------------------------------------------------------------
// Remediation
// ---------------------------------------------------------------------------

/**
 * Refuses unless the owner is current staff of the franchise or of HQ (a
 * core read in its own transaction, D9): the person accountable must be
 * someone who can act and be told.
 */
async function assertCurrentStaff(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
): Promise<void> {
  const found = await withTransactionContext(db, context, async (tx) => {
    for (const tenant of [tenantId, HQ_TENANT_ID]) {
      if ((await findActiveMembershipId(tx, tenant, personId)) !== null) return true;
    }
    return false;
  });
  if (!found)
    throw new UnprocessableEntityException({ code: 'franchise.remediation_owner_invalid' });
}

/** Records a remediation item on the open case: what, who owns it and by when. */
export async function createRemediationItem(
  db: Database,
  write: OnboardingWrite,
  body: CreateRemediationItemRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertCurrentStaff(db, context, tenantId, body.ownerPersonId);
  const outcome = await execute(db, write, context, async (tx) => {
    const open = await lockOpenCase(tx, tenantId);
    const result = await tx.execute<{ id: string }>(
      sql`INSERT INTO franchise.remediation_items (tenant_id, case_id, category, description,
            owner_person_id, due_on, created_by)
          VALUES (${tenantId}::uuid, ${open.id}::uuid, ${body.category}, ${body.description},
                  ${body.ownerPersonId}::uuid, ${body.dueOn}::date, ${caller.personId}::uuid)
          RETURNING id::text`,
    );
    const id = result.rows[0]!.id;
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.remediation_item.created',
      targetType: 'franchise.remediation_item',
      targetId: id,
      route: write.idempotency.route,
      reasonCode: body.category,
    });
    return written('franchise.remediation_item', id, 201);
  });
  return respond(db, write, outcome);
}

/** Locks an item for its row version check, or 404. */
async function lockItem(
  tx: ContextTransaction,
  tenantId: string,
  itemId: string,
): Promise<{ status: string; row_version: number }> {
  if (!isUuid(itemId)) throw new NotFoundException();
  const result = await tx.execute<{ status: string; row_version: number }>(
    sql`SELECT i.status, i.row_version FROM franchise.remediation_items i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

/**
 * Submits evidence for an open item: a checked upload of purpose
 * `franchise.remediation_evidence` by the caller, who submits what it
 * evidences (task 20 asks the same of signed agreements).
 */
export async function submitRemediationEvidence(
  db: Database,
  write: OnboardingWrite,
  itemId: string,
  body: SubmitRemediationEvidenceRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertCheckedFile(db, context, tenantId, body.fileId, 'franchise.remediation_evidence');
  const outcome = await execute(db, write, context, async (tx) => {
    const item = await lockItem(tx, tenantId, itemId);
    if (item.row_version !== body.rowVersion) {
      throw new ConflictException({ code: 'franchise.version_conflict' });
    }
    const result = await tx.execute<{ id: string }>(
      sql`INSERT INTO franchise.remediation_evidence (tenant_id, item_id, file_id, submitted_by)
          VALUES (${tenantId}::uuid, ${itemId}::uuid, ${body.fileId}::uuid,
                  ${caller.personId}::uuid)
          RETURNING id::text`,
    );
    await tx.execute(
      sql`UPDATE franchise.remediation_items i
             SET status = 'evidence_submitted', row_version = i.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
    );
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.remediation_evidence.submitted',
      targetType: 'franchise.remediation_item',
      targetId: itemId,
      route: write.idempotency.route,
    });
    return written('franchise.remediation_evidence', result.rows[0]!.id, 201);
  });
  return respond(db, write, outcome);
}

/**
 * The second person's decision on submitted evidence (step-up): `accepted`
 * closes the item on the latest evidence; `reopened` sends it back. The
 * submitter never accepts their own evidence (four eyes, in the database).
 */
export async function decideRemediationItem(
  db: Database,
  write: OnboardingWrite,
  itemId: string,
  body: DecideRemediationItemRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await execute(db, write, context, async (tx) => {
    const item = await lockItem(tx, tenantId, itemId);
    if (item.row_version !== body.rowVersion) {
      throw new ConflictException({ code: 'franchise.version_conflict' });
    }
    if (item.status !== 'evidence_submitted') {
      throw new ConflictException({ code: 'franchise.remediation_transition_invalid' });
    }
    if (body.outcome === 'accepted') {
      await tx.execute(
        sql`UPDATE franchise.remediation_items i
               SET status = 'closed', closed_by = ${caller.personId}::uuid,
                   closed_at = pg_catalog.now(),
                   close_evidence_id = (SELECT e.id FROM franchise.remediation_evidence e
                                         WHERE e.tenant_id = i.tenant_id AND e.item_id = i.id
                                         ORDER BY e.submitted_at DESC, e.id DESC
                                         LIMIT 1),
                   row_version = i.row_version + 1, updated_at = pg_catalog.now()
             WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
      );
    } else {
      await tx.execute(
        sql`UPDATE franchise.remediation_items i
               SET status = 'open', row_version = i.row_version + 1, updated_at = pg_catalog.now()
             WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
      );
    }
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action:
        body.outcome === 'accepted'
          ? 'franchise.remediation_item.closed'
          : 'franchise.remediation_item.reopened',
      targetType: 'franchise.remediation_item',
      targetId: itemId,
      route: write.idempotency.route,
      admin: true,
    });
    return written('franchise.remediation_item', itemId);
  });
  return respond(db, write, outcome);
}

/**
 * Whether the franchise's agreement has lapsed (franchise.agreement_lapsed(),
 * the definition the expiry trigger uses), read in its own transaction.
 */
export async function agreementLapsed(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ lapsed: boolean }>(
      sql`SELECT franchise.agreement_lapsed(${tenantId}::uuid) AS lapsed`,
    );
    return result.rows[0]?.lapsed === true;
  });
}
