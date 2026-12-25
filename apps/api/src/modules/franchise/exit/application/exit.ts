import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ExitBlocker, ExitCase, ExitStepResult } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  closeEndedFranchiseAdmissions,
  EXIT_ACCEPTED_PAGE,
  listExitAcceptedApplications,
} from '../../../admissions/index.js';
import { readExitRefundObligations } from '../../../finance/index.js';
import { endFranchiseAccess } from '../../../identity/index.js';
import { endFranchiseStudentLinks, enrolledApplicationIds } from '../../../sis/index.js';
import {
  auditStep,
  hqContext,
  onboardingProblem,
  type OnboardingCaller,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';

// The exit of an ended franchise (Milestone 1 task 51, go-live gate (e);
// SRS FMS-10, REG-06, HEF-12, §27 ExitPlan; milestone Decisions 9, 18, 32;
// migrations 20261230500100 to 20261230500400). Every step needs
// `franchise.exit.approve` on the franchise (the route) and the database
// checks it again (core.caller_may_exit_franchise(): a standard HQ grant,
// the franchise terminated or expired).
//
//   open             the exit case names the approved teach-out plan, which
//                    becomes active in the same transaction;
//   remove access    identity ends the memberships, revokes the grants and
//                    ends the sessions (three core transactions, each safe
//                    to repeat), then the case is stamped, which the guard
//                    allows only when no membership is left live;
//   move students    admissions withdraws the franchise's catalog entries
//                    and moves its live applications to HQ (Milestone 2
//                    task 10); sis opens a `teach_out` link from each
//                    served student to the successor (HQ), then closes
//                    every student link of the franchise (academic rows and
//                    the student's own access stay as they are); the case
//                    is stamped only when no franchise link is open;
//   refunds          read from finance (task 54 rules), settled through the
//                    task 54 routes;
//   exit             the lifecycle's two-person `-> exited` step
//                    (franchise-lifecycle.ts, `exit`).
//
// Each module is read or written in a transaction of its own (D9). The
// stamp and its audit event commit together, with the idempotency key; a
// repeat with the same key answers the stored result, and a step already
// stamped is refused without its key (`franchise.exit_step_done`).

interface ExitCaseRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  teach_out_plan_id: string | null;
  successor_tenant_id: string;
  opened_by: string;
  opened_at: Date | string;
  access_removed_by: string | null;
  access_removed_at: Date | string | null;
  students_moved_by: string | null;
  students_moved_at: Date | string | null;
  row_version: number;
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

async function caseRow(tx: ContextTransaction, tenantId: string): Promise<ExitCaseRow | undefined> {
  const result = await tx.execute<ExitCaseRow>(
    sql`SELECT e.tenant_id::text, e.id::text, e.teach_out_plan_id::text,
               e.successor_tenant_id::text, e.opened_by::text, e.opened_at,
               e.access_removed_by::text, e.access_removed_at, e.students_moved_by::text,
               e.students_moved_at, e.row_version
          FROM franchise.exit_cases e
         WHERE e.tenant_id = ${tenantId}::uuid`,
  );
  return result.rows[0];
}

/** What still stops the franchise's exit (franchise.exit_blockers()); empty when it may exit. */
export async function exitBlockers(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<ExitBlocker[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ blockers: ExitBlocker[] }>(
      sql`SELECT franchise.exit_blockers(${tenantId}::uuid) AS blockers`,
    );
    return result.rows[0]?.blockers ?? [];
  });
}

/** The franchise's exit case with its blockers and refund obligations, or 404. */
export async function readExitCase(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<ExitCase> {
  const context = hqContext(caller, tenantId);
  const row = await withTransactionContext(db, context, (tx) => caseRow(tx, tenantId));
  if (row === undefined) throw new NotFoundException();
  const blockers = await exitBlockers(db, context, tenantId);
  const refunds = await readExitRefundObligations(db, context, tenantId);
  return {
    tenantId: row.tenant_id,
    id: row.id,
    teachOutPlanId: row.teach_out_plan_id,
    successorTenantId: row.successor_tenant_id,
    openedBy: row.opened_by,
    openedAt: iso(row.opened_at)!,
    accessRemovedBy: row.access_removed_by,
    accessRemovedAt: iso(row.access_removed_at),
    studentsMovedBy: row.students_moved_by,
    studentsMovedAt: iso(row.students_moved_at),
    rowVersion: row.row_version,
    blockers,
    refunds,
  };
}

/** The outcome of an exit step with the case after it. */
export interface ExitOutcome<B> {
  readonly outcome: IdempotentOutcome<string>;
  readonly body: B;
}

function exitWrite(
  db: Database,
  write: OnboardingWrite,
  statusCode: 200 | 201,
  work: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return executeIdempotent(
    db,
    hqContext(write.caller, write.tenantId),
    { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
    async (tx) => {
      const id = await work(tx);
      return {
        result: { statusCode, resourceType: 'franchise.exit_case', resourceId: id },
        value: id,
      };
    },
    { keySchema: 'franchise' },
  );
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // The sis and admissions definers' refusals have their own prefixes.
    if (error instanceof Error) {
      const text = errorText(error);
      if (/(?:sis|admissions)\.permission_denied:/.test(text)) {
        throw new ForbiddenException({ code: 'franchise.permission_denied' });
      }
      if (/sis\.(successor_invalid|teach_out_plan_required):/.test(text)) {
        throw new ConflictException({ code: 'franchise.exit_teach_out_not_active' });
      }
    }
    throw onboardingProblem(error, 'franchise.exit_case_exists');
  }
}

function errorText(error: Error): string {
  let text = error.message;
  let current: unknown = error.cause;
  for (let depth = 0; depth < 3 && current instanceof Error; depth += 1) {
    text += ` ${current.message}`;
    current = current.cause;
  }
  return text;
}

/**
 * Opens the exit case of a terminated or expired franchise: it names the
 * approved teach-out plan, which becomes active (HEF-12, Decisions 18).
 */
export async function openExitCase(
  db: Database,
  write: OnboardingWrite,
): Promise<ExitOutcome<ExitCase>> {
  const outcome = await mapped(() =>
    exitWrite(db, write, 201, async (tx) => {
      // One case per franchise; a second open is a conflict, not a plan error.
      const existing = await tx.execute<{ one: number }>(
        sql`SELECT 1 AS one FROM franchise.exit_cases c WHERE c.tenant_id = ${write.tenantId}::uuid`,
      );
      if (existing.rows.length > 0) {
        throw new ConflictException({ code: 'franchise.exit_case_exists' });
      }
      const plan = await tx.execute<{ id: string; successor_tenant_id: string }>(
        sql`SELECT p.id::text, p.successor_tenant_id::text FROM franchise.teach_out_plans p
             WHERE p.tenant_id = ${write.tenantId}::uuid AND p.status = 'approved'
             ORDER BY p.version_no DESC
             LIMIT 1`,
      );
      // A franchise that never had a student may have no approved plan
      // (terminated during onboarding): its case opens without one, with
      // HQ as successor; the guard refuses it while any student is linked.
      const approved = plan.rows[0];
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO franchise.exit_cases (tenant_id, teach_out_plan_id, successor_tenant_id,
                                              opened_by)
            VALUES (${write.tenantId}::uuid, ${approved?.id ?? null}::uuid,
                    ${approved?.successor_tenant_id ?? HQ_TENANT_ID}::uuid,
                    ${write.caller.personId}::uuid)
            RETURNING id::text`,
      );
      if (approved !== undefined) {
        await tx.execute(
          sql`UPDATE franchise.teach_out_plans p
                 SET status = 'active', row_version = p.row_version + 1,
                     updated_at = pg_catalog.now()
               WHERE p.tenant_id = ${write.tenantId}::uuid AND p.id = ${approved.id}::uuid`,
        );
      }
      const id = inserted.rows[0]!.id;
      await auditStep(tx, {
        tenantId: write.tenantId,
        personId: write.caller.personId,
        action: 'franchise.exit.opened',
        targetType: 'franchise.exit_case',
        targetId: id,
        route: write.idempotency.route,
        admin: true,
      });
      return id;
    }),
  );
  return { outcome, body: await readExitCase(db, write.caller, write.tenantId) };
}

type ExitStep = 'access' | 'students';

/**
 * A step already stamped answers its stored result on a retry with the
 * same key; without the key it is refused.
 */
function replayOnly(db: Database, write: OnboardingWrite): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    exitWrite(db, write, 200, () =>
      Promise.reject(new ConflictException({ code: 'franchise.exit_step_done' })),
    ),
  );
}

async function stampStep(
  db: Database,
  write: OnboardingWrite,
  step: ExitStep,
  doWork: (context: TransactionContext, row: ExitCaseRow) => Promise<number>,
): Promise<ExitOutcome<ExitStepResult>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await withTransactionContext(db, context, (tx) => caseRow(tx, write.tenantId));
  if (row === undefined) throw new ConflictException({ code: 'franchise.exit_case_missing' });
  const stamped = step === 'access' ? row.access_removed_at : row.students_moved_at;
  if (stamped !== null) {
    const outcome = await replayOnly(db, write);
    return {
      outcome,
      body: { exitCase: await readExitCase(db, write.caller, write.tenantId), changed: 0 },
    };
  }
  const changed = await mapped(() => doWork(context, row));
  const outcome = await mapped(() =>
    exitWrite(db, write, 200, async (tx) => {
      await tx.execute(
        step === 'access'
          ? sql`UPDATE franchise.exit_cases e
                   SET access_removed_by = ${write.caller.personId}::uuid,
                       access_removed_at = pg_catalog.now(), row_version = e.row_version + 1
                 WHERE e.tenant_id = ${write.tenantId}::uuid AND e.id = ${row.id}::uuid`
          : sql`UPDATE franchise.exit_cases e
                   SET students_moved_by = ${write.caller.personId}::uuid,
                       students_moved_at = pg_catalog.now(), row_version = e.row_version + 1
                 WHERE e.tenant_id = ${write.tenantId}::uuid AND e.id = ${row.id}::uuid`,
      );
      await auditStep(tx, {
        tenantId: write.tenantId,
        personId: write.caller.personId,
        action:
          step === 'access' ? 'franchise.exit.access_removed' : 'franchise.exit.students_moved',
        targetType: 'franchise.exit_case',
        targetId: row.id,
        route: write.idempotency.route,
        admin: true,
      });
      return row.id;
    }),
  );
  return {
    outcome,
    body: { exitCase: await readExitCase(db, write.caller, write.tenantId), changed },
  };
}

/**
 * Ends every franchise person's access (memberships, role grants,
 * sessions) and stamps the case once none is left (FMS-10, Decisions 32).
 */
export function removeExitAccess(
  db: Database,
  write: OnboardingWrite,
): Promise<ExitOutcome<ExitStepResult>> {
  return stampStep(db, write, 'access', async (context) => {
    const ended = await endFranchiseAccess(db, context, write.tenantId);
    return ended.membershipsEnded;
  });
}

/**
 * The franchise's accepted applications still waiting for their
 * enrollment: every page of its accepted applications (admissions), less
 * those sis says are enrolled (D9). The database trusts this list (it
 * cannot read sis); the step is the exit operator's only.
 */
async function pendingAcceptedApplications(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<string[]> {
  const pending: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await listExitAcceptedApplications(db, context, tenantId, after);
    const enrolled = await enrolledApplicationIds(db, context, tenantId, page);
    pending.push(...page.filter((id) => !enrolled.has(id)));
    if (page.length < EXIT_ACCEPTED_PAGE) return pending;
    after = page[page.length - 1]!;
  }
}

/**
 * Moves every applicant and student out of the franchise: its catalog
 * entries are withdrawn and its live applications move to HQ (task M2-10);
 * its student links close (their record, enrollments and own access stay;
 * HQ, the successor, keeps the record). Stamps the case once no link is
 * open and no live application is left (FMS-10, REG-06); else 409
 * `franchise.exit_applications_left`, and the step is run again (after a
 * hold's release). `changed` counts the student links ended.
 */
export function moveExitStudents(
  db: Database,
  write: OnboardingWrite,
): Promise<ExitOutcome<ExitStepResult>> {
  return stampStep(db, write, 'students', async (context, row) => {
    const admissions = await closeEndedFranchiseAdmissions(
      db,
      context,
      write.tenantId,
      await pendingAcceptedApplications(db, context, write.tenantId),
    );
    const moved = await endFranchiseStudentLinks(db, context, {
      tenantId: write.tenantId,
      successorTenantId: row.successor_tenant_id,
      teachOutPlanId: row.teach_out_plan_id,
      correlationId: getCorrelationId(),
    });
    // Not stamped while an application is still with the franchise (a
    // legal hold, SEC-08, or a later batch): HQ runs the step again.
    if (admissions.applicationsLeft > 0) {
      throw new ConflictException({ code: 'franchise.exit_applications_left' });
    }
    return moved;
  });
}
