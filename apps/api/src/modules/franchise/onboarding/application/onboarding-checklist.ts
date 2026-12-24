import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { OnboardingTaskCode, RecordOnboardingTaskRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { currentStaffMembershipIds } from '../../../identity/index.js';
import { taskEntryProblem } from '../domain/onboarding-rules.js';
import {
  assertCheckedFile,
  assertTenantStatus,
  auditStep,
  hqContext,
  type OnboardingWrite,
} from './onboarding-common.js';
import { onboardingStep, written, type OnboardingOutcome } from './onboarding-view.js';

// The onboarding checklist (Milestone 1 task 21; FMS-07, OPS-05).

/** Statuses in which the checklist takes entries. */
const CHECKLIST_STATUSES = ['onboarding'] as const;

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

/**
 * Checks that read another module before a checklist entry is recorded
 * (D9): staff identities need a current staff membership (task 3
 * invitations); staff training needs a current passed training check of
 * every current staff member (OPS-05).
 */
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
  return onboardingStep(db, write, context, async (tx) => {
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
  });
}
