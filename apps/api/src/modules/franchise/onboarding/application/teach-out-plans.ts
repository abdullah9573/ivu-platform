import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  ApproveTeachOutPlanRequest,
  CreateTeachOutPlanRequest,
  TeachOutPlan,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import {
  assertCheckedFile,
  assertTenantStatus,
  auditStep,
  hqContext,
  isUuid,
  type OnboardingWrite,
} from './onboarding-common.js';
import { readPlans } from './onboarding-rows.js';
import {
  TEACH_OUT_STATUSES,
  onboardingStep,
  written,
  type OnboardingOutcome,
} from './onboarding-view.js';

// Teach-out plans (Milestone 1 task 21; REG-06, HEF-12; Decisions 18, 44).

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
  return onboardingStep(
    db,
    write,
    context,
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
    // The one-draft index, or two preparers racing for the next number.
    'franchise.teach_out_draft_exists',
  );
}

/** The franchise's plan, locked for the step, or 404. */
export async function lockPlan(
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
  return onboardingStep(db, write, context, async (tx) => {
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
  });
}
