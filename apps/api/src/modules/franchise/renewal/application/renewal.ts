import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { RenewalDecisionRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  auditStep,
  hqContext,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';
import { addDays, renewalTermProblem } from '../domain/renewal-rules.js';
import { readCurrentVersion } from './renewal-reads.js';
import { execute, lockOpenCase, respond, written, type RenewalOutcome } from './renewal-steps.js';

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
