import type {
  CreateFeeScheduleRequest,
  CreateFeeVersionRequest,
  FeeSchedule,
  FeeScheduleVersion,
  ListFeeSchedulesQuery,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import {
  auditFinanceWrite,
  financeRead,
  financeWrite,
  iso,
  isoOrNull,
  notFound,
  refusalsMapped,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';

// Fee schedules and their versions (Milestone 1 task 18; CMS-FIN-01,
// FINF-01, DM-2; database design D8, D16). A schedule belongs to its book:
// HQ's is the default, a franchise's is its local tuition. A version is
// drafted whole (items and installment plans in one request), submitted,
// then approved or rejected by a second person after a fresh step-up
// sign-in; the database guards hold every rule (immutable once submitted,
// approver never the creator or submitter, shares adding up to 10,000 bp).
// Who may approve is the route's permission: `finance.fee.approve` is held
// only by HQ's finance approver, which reaches the franchise books below
// HQ, so HQ approves a franchise's local tuition and no franchise role does
// (DM-2; option A, owner decision on PR #62, 2026-12-21).

interface ScheduleRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  scope: FeeSchedule['scope'];
  program_id: string | null;
  created_at_ms: number;
}

const SCHEDULE_COLUMNS = sql`s.id::text, s.tenant_id::text, s.code, s.name, s.scope,
  s.program_id::text, (extract(epoch FROM s.created_at) * 1000)::float8 AS created_at_ms`;

function toSchedule(row: ScheduleRow): FeeSchedule {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    scope: row.scope,
    programId: row.program_id,
    createdAt: iso(row.created_at_ms),
  };
}

async function readScheduleRow(tx: ContextTransaction, tenantId: string, id: string) {
  const result = await tx.execute<ScheduleRow>(
    sql`SELECT ${SCHEDULE_COLUMNS} FROM finance.fee_schedules s
         WHERE s.tenant_id = ${tenantId}::uuid AND s.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSchedule(row);
}

/** A created or replayed fee schedule. */
export interface FeeScheduleOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly schedule: FeeSchedule;
}

/** Creates a fee schedule in the book of the path. */
export async function createFeeSchedule(
  db: Database,
  request: FinanceWriteRequest,
  body: CreateFeeScheduleRequest,
): Promise<FeeScheduleOutcome> {
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.fee_schedule' },
    async (tx) => {
      const exists = await tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM finance.fee_schedules s
                            WHERE s.tenant_id = ${request.tenantId}::uuid
                              AND s.code = ${body.code}) AS found`,
      );
      if (exists.rows[0]?.found === true) throw new BillingError('finance.code_taken');
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.fee_schedules (tenant_id, code, name, program_id)
            VALUES (${request.tenantId}::uuid, ${body.code}, ${body.name},
                    ${body.programId ?? null}::uuid)
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.fee_schedule.created',
        targetType: 'finance.fee_schedule',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  const id = resourceIdOf(outcome);
  const schedule = await financeRead(db, request.caller, (tx) =>
    readScheduleRow(tx, request.tenantId, id),
  );
  if (schedule === undefined) throw notFound();
  return { outcome, schedule };
}

/** One page of the book's fee schedules, in id order. */
export function listFeeSchedules(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListFeeSchedulesQuery & { readonly afterId?: string },
): Promise<FeeSchedule[]> {
  return financeRead(db, caller, async (tx) => {
    const result = await tx.execute<ScheduleRow>(
      sql`SELECT ${SCHEDULE_COLUMNS} FROM finance.fee_schedules s
           WHERE s.tenant_id = ${tenantId}::uuid
             AND (${query.afterId ?? null}::uuid IS NULL OR s.id > ${query.afterId ?? null}::uuid)
           ORDER BY s.id LIMIT ${query.limit + 1}`,
    );
    return result.rows.map(toSchedule);
  });
}

interface VersionRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  fee_schedule_id: string;
  version_no: number;
  effective_from: string;
  currency: string;
  status: FeeScheduleVersion['status'];
  created_by: string;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at_ms: number | null;
  decision_reason_code: string | null;
}

/** The items of one version, in code order. */
async function readFeeItems(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<FeeScheduleVersion['items']> {
  const items = await tx.execute<{
    id: string;
    code: string;
    description: string;
    kind: FeeScheduleVersion['items'][number]['kind'];
    amount_minor: string;
    tax_code_id: string | null;
    intake_id: string | null;
  }>(
    sql`SELECT i.id::text, i.code, i.description, i.kind, i.amount_minor::text,
               i.tax_code_id::text, i.intake_id::text
          FROM finance.fee_items i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.fee_schedule_version_id = ${versionId}::uuid
         ORDER BY i.code`,
  );
  return items.rows.map((item) => ({
    id: item.id,
    code: item.code,
    description: item.description,
    kind: item.kind,
    amountMinor: item.amount_minor,
    taxCodeId: item.tax_code_id,
    intakeId: item.intake_id,
  }));
}

/** The installment plans of one version with their lines, in code and line order. */
async function readInstallmentPlans(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<FeeScheduleVersion['installmentPlans']> {
  const plans = await tx.execute<{
    id: string;
    code: string;
    name: string;
    line_no: number;
    due_offset_days: number | null;
    due_on: string | null;
    share_bp: number;
  }>(
    sql`SELECT p.id::text, p.code, p.name, l.line_no, l.due_offset_days, l.due_on::text,
               l.share_bp
          FROM finance.installment_plans p
          JOIN finance.installment_plan_lines l ON l.tenant_id = p.tenant_id AND l.plan_id = p.id
         WHERE p.tenant_id = ${tenantId}::uuid AND p.fee_schedule_version_id = ${versionId}::uuid
         ORDER BY p.code, l.line_no`,
  );
  const byPlan = new Map<string, FeeScheduleVersion['installmentPlans'][number]>();
  for (const line of plans.rows) {
    const plan = byPlan.get(line.id) ?? {
      id: line.id,
      code: line.code,
      name: line.name,
      installments: [],
    };
    plan.installments.push({
      lineNo: line.line_no,
      dueOffsetDays: line.due_offset_days,
      dueOn: line.due_on,
      shareBp: line.share_bp,
    });
    byPlan.set(line.id, plan);
  }
  return [...byPlan.values()];
}

/** Reads one version with its items and plans, or undefined outside the book. */
export async function readFeeVersionIn(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
): Promise<FeeScheduleVersion | undefined> {
  const result = await tx.execute<VersionRow>(
    sql`SELECT v.id::text, v.tenant_id::text, v.fee_schedule_id::text, v.version_no,
               v.effective_from::text, v.currency, v.status, v.created_by::text,
               v.submitted_by::text, v.decided_by::text,
               (extract(epoch FROM v.decided_at) * 1000)::float8 AS decided_at_ms,
               v.decision_reason_code
          FROM finance.fee_schedule_versions v
         WHERE v.tenant_id = ${tenantId}::uuid AND v.id = ${versionId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  const items = await readFeeItems(tx, tenantId, versionId);
  const installmentPlans = await readInstallmentPlans(tx, tenantId, versionId);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    feeScheduleId: row.fee_schedule_id,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    currency: row.currency,
    status: row.status,
    createdBy: row.created_by,
    submittedBy: row.submitted_by,
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at_ms),
    decisionReasonCode: row.decision_reason_code,
    items,
    installmentPlans,
  };
}

/** Reads one version of the book. */
export async function readFeeVersion(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  versionId: string,
): Promise<FeeScheduleVersion> {
  const version = await financeRead(db, caller, (tx) => readFeeVersionIn(tx, tenantId, versionId));
  if (version === undefined) throw notFound();
  return version;
}

/** A created, changed or replayed version. */
export interface FeeVersionOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly version: FeeScheduleVersion;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
) {
  const version = await readFeeVersion(db, request.caller, request.tenantId, resourceIdOf(outcome));
  return { outcome, version };
}

/** Refuses repeated item or plan codes and plans whose shares do not add up to 10,000 bp. */
function checkVersionBody(body: CreateFeeVersionRequest): void {
  const codes = new Set(body.items.map((item) => item.code));
  const planCodes = new Set(body.installmentPlans.map((plan) => plan.code));
  if (codes.size !== body.items.length || planCodes.size !== body.installmentPlans.length) {
    throw new BillingError('finance.code_taken');
  }
  for (const plan of body.installmentPlans) {
    const shares = plan.installments.reduce((sum, line) => sum + line.shareBp, 0);
    if (shares !== 10_000) throw new BillingError('finance.installment_shares');
  }
}

/** Inserts the items of a new draft version, in request order. */
async function insertFeeItems(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  items: CreateFeeVersionRequest['items'],
): Promise<void> {
  for (const item of items) {
    await tx.execute(
      sql`INSERT INTO finance.fee_items (tenant_id, fee_schedule_version_id, code, description,
                                             kind, amount_minor, tax_code_id, intake_id)
              VALUES (${tenantId}::uuid, ${versionId}::uuid, ${item.code},
                      ${item.description}, ${item.kind}, ${item.amountMinor}::bigint,
                      ${item.taxCodeId ?? null}::uuid, ${item.intakeId ?? null}::uuid)`,
    );
  }
}

/** Inserts the installment plans of a new draft version with their lines, in request order. */
async function insertInstallmentPlans(
  tx: ContextTransaction,
  tenantId: string,
  versionId: string,
  plans: CreateFeeVersionRequest['installmentPlans'],
): Promise<void> {
  for (const plan of plans) {
    const created = await tx.execute<{ id: string }>(
      sql`INSERT INTO finance.installment_plans (tenant_id, fee_schedule_version_id, code, name)
              VALUES (${tenantId}::uuid, ${versionId}::uuid, ${plan.code}, ${plan.name})
              RETURNING id::text`,
    );
    const planId = created.rows[0]!.id;
    let lineNo = 0;
    for (const line of plan.installments) {
      lineNo += 1;
      await tx.execute(
        sql`INSERT INTO finance.installment_plan_lines
                  (tenant_id, plan_id, line_no, due_offset_days, due_on, share_bp)
                VALUES (${tenantId}::uuid, ${planId}::uuid, ${lineNo},
                        ${line.dueOffsetDays ?? null}::integer, ${line.dueOn ?? null}::date,
                        ${line.shareBp})`,
      );
    }
  }
}

/**
 * Drafts the next version of a schedule with its items and installment
 * plans, in one transaction (the database refuses any item added later).
 */
export async function createFeeVersion(
  db: Database,
  request: FinanceWriteRequest,
  scheduleId: string,
  body: CreateFeeVersionRequest,
): Promise<FeeVersionOutcome> {
  await refusalsMapped(async () => {
    checkVersionBody(body);
  });
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.fee_schedule_version' },
    async (tx) => {
      const schedule = await readScheduleRow(tx, request.tenantId, scheduleId);
      if (schedule === undefined) throw notFound();
      // The next number; a concurrent draft fails on the unique key (409).
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.fee_schedule_versions
              (tenant_id, fee_schedule_id, version_no, effective_from, currency)
            SELECT ${request.tenantId}::uuid, ${scheduleId}::uuid,
                   coalesce(max(v.version_no), 0) + 1, ${body.effectiveFrom}::date,
                   ${body.currency}
              FROM finance.fee_schedule_versions v
             WHERE v.tenant_id = ${request.tenantId}::uuid
               AND v.fee_schedule_id = ${scheduleId}::uuid
            RETURNING id::text`,
      );
      const versionId = inserted.rows[0]!.id;
      await insertFeeItems(tx, request.tenantId, versionId, body.items);
      await insertInstallmentPlans(tx, request.tenantId, versionId, body.installmentPlans);
      await auditFinanceWrite(tx, request, {
        action: 'finance.fee_schedule_version.drafted',
        targetType: 'finance.fee_schedule_version',
        targetId: versionId,
      });
      return { id: versionId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

/** The status steps of a version a route may ask for. */
export type FeeVersionStep =
  | { readonly action: 'submit' }
  | { readonly action: 'approve' }
  | { readonly action: 'reject'; readonly reasonCode: string };

const STEP_STATUS = { submit: 'submitted', approve: 'approved', reject: 'rejected' } as const;

/**
 * Moves a version one step: submit (from draft), approve or reject (from
 * submitted, by a second person). The guard trigger sets the actor and
 * refuses any other step or a self-approval (D16).
 */
export async function stepFeeVersion(
  db: Database,
  request: FinanceWriteRequest,
  versionId: string,
  step: FeeVersionStep,
): Promise<FeeVersionOutcome> {
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.fee_schedule_version' },
    async (tx) => {
      const status = STEP_STATUS[step.action];
      const reason = step.action === 'reject' ? step.reasonCode : null;
      const updated = await tx.execute<{ id: string }>(
        sql`UPDATE finance.fee_schedule_versions v
               SET status = ${status}, decision_reason_code = ${reason}
             WHERE v.tenant_id = ${request.tenantId}::uuid AND v.id = ${versionId}::uuid
            RETURNING v.id::text`,
      );
      if (updated.rows[0] === undefined) throw notFound();
      await auditFinanceWrite(tx, request, {
        action: `finance.fee_schedule_version.${status}`,
        targetType: 'finance.fee_schedule_version',
        targetId: versionId,
        ...(reason === null ? {} : { reasonCode: reason }),
      });
      return { id: versionId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
