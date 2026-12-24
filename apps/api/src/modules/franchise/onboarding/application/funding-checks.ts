import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  DecideFundingCheckRequest,
  FundingCheck,
  SubmitFundingCheckRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction, Database } from '../../../../platform/index.js';
import { fundingOutcome } from '../domain/onboarding-rules.js';
import {
  assertCheckedFile,
  assertTenantStatus,
  auditStep,
  hqContext,
  isUuid,
  type OnboardingWrite,
} from './onboarding-common.js';
import { readFundingChecks } from './onboarding-rows.js';
import {
  TEACH_OUT_STATUSES,
  onboardingStep,
  written,
  type OnboardingOutcome,
} from './onboarding-view.js';
import { lockPlan } from './teach-out-plans.js';

// Teach-out funding checks (Milestone 1 task 21; HEF-12; Decisions 37;
// owner decision 2026-12-23: HQ finance checks the evidence).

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
  return onboardingStep(
    db,
    write,
    context,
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
    // One submission per plan waits for its check (commit security review).
    'franchise.funding_check_pending',
  );
}

/** The plan's submitted check, locked, at the version the caller read. */
async function lockSubmittedCheck(
  tx: ContextTransaction,
  tenantId: string,
  planId: string,
  checkId: string,
  rowVersion: number,
): Promise<FundingCheck> {
  if (!isUuid(checkId)) throw new NotFoundException();
  const locked = await tx.execute<{ id: string }>(
    sql`SELECT f.id::text FROM franchise.teach_out_funding_checks f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${checkId}::uuid
           AND f.plan_id = ${planId}::uuid
           FOR UPDATE`,
  );
  if (locked.rows[0] === undefined) throw new NotFoundException();
  const check = (await readFundingChecks(tx, tenantId, checkId))[0]!;
  if (check.rowVersion !== rowVersion) {
    throw new ConflictException({ code: 'franchise.version_conflict' });
  }
  if (check.status !== 'submitted') {
    throw new ConflictException({ code: 'franchise.funding_check_decided' });
  }
  return check;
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
  return onboardingStep(db, write, context, async (tx) => {
    const check = await lockSubmittedCheck(tx, tenantId, planId, checkId, body.rowVersion);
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
  });
}
