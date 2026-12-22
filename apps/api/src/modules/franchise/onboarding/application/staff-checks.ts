import { ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import type { RecordStaffCheckRequest, StaffCheck, StaffCheckList } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { currentStaffMembershipIds, membershipBelongsTo } from '../../../identity/index.js';
import {
  assertCheckedFile,
  auditStep,
  mapped,
  tenantContext,
  type OnboardingCaller,
  type OnboardingWrite,
} from './onboarding-common.js';

// Staff checks (Milestone 1 task 21; OPS-05 "training, background checks
// where lawful, role expiry"): the franchise's staff admins and HQ staff
// admins (the route and the database check `core.membership.manage`; never
// for one's own membership) record training, background
// checks and certifications of the tenant's current staff memberships,
// with an expiry. Entries are append-only; a later entry of the same kind
// replaces an earlier one, and an expired one no longer counts. Background
// check documents are never uploaded (special-category data, threat model
// 3.1); only the outcome is kept.

/** A write's outcome and the tenant's staff checks. */
export interface StaffCheckOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly list: StaffCheckList;
}

/** Why a staff check is malformed, or null (the table checks say the same). */
export function staffCheckProblem(body: RecordStaffCheckRequest): string | null {
  if (body.outcome === 'not_applicable' && body.kind !== 'background_check') {
    return 'franchise.staff_check_not_applicable_refused';
  }
  if (body.outcome === 'not_applicable' && body.reasonCode === undefined) {
    return 'franchise.staff_check_reason_missing';
  }
  if (body.kind === 'background_check' && body.evidenceFileId !== undefined) {
    return 'franchise.staff_check_document_refused';
  }
  if (
    body.kind !== 'background_check' &&
    body.outcome === 'passed' &&
    body.evidenceFileId === undefined
  ) {
    return 'franchise.staff_check_evidence_missing';
  }
  if (body.expiresOn !== undefined && body.expiresOn <= body.checkedOn) {
    return 'franchise.staff_check_expiry_invalid';
  }
  return null;
}

/** The tenant's staff checks, newest first (at most 500), with whether each still counts. */
export async function listStaffChecks(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<StaffCheckList> {
  return withTransactionContext(db, tenantContext(caller, tenantId), async (tx) => {
    const result = await tx.execute<{
      id: string;
      membership_id: string;
      kind: StaffCheck['kind'];
      outcome: StaffCheck['outcome'];
      checked_on: string;
      expires_on: string | null;
      evidence_file_id: string | null;
      reason_code: string | null;
      recorded_by: string;
      recorded_at_ms: number;
      current: boolean;
    }>(
      sql`SELECT s.id::text, s.membership_id::text, s.kind, s.outcome, s.checked_on::text,
                 s.expires_on::text, s.evidence_file_id::text, s.reason_code, s.recorded_by::text,
                 (extract(epoch FROM s.recorded_at) * 1000)::float8 AS recorded_at_ms,
                 (s.expires_on IS NULL
                    OR s.expires_on >= (pg_catalog.now() AT TIME ZONE 'UTC')::date)
                 AND NOT EXISTS (SELECT 1 FROM franchise.staff_checks l
                                  WHERE l.tenant_id = s.tenant_id
                                    AND l.membership_id = s.membership_id AND l.kind = s.kind
                                    AND (l.recorded_at, l.id) > (s.recorded_at, s.id)) AS current
            FROM franchise.staff_checks s
           WHERE s.tenant_id = ${tenantId}::uuid
           ORDER BY s.recorded_at DESC, s.id DESC
           LIMIT 500`,
    );
    return {
      items: result.rows.map((row) => ({
        id: row.id,
        membershipId: row.membership_id,
        kind: row.kind,
        outcome: row.outcome,
        checkedOn: row.checked_on,
        expiresOn: row.expires_on,
        evidenceFileId: row.evidence_file_id,
        reasonCode: row.reason_code,
        recordedBy: row.recorded_by,
        recordedAt: new Date(row.recorded_at_ms).toISOString(),
        current: row.current,
      })),
    };
  });
}

/**
 * Records a staff check of one of the tenant's current staff memberships
 * (read through the identity module in its own transaction, D9).
 */
export async function recordStaffCheck(
  db: Database,
  write: OnboardingWrite,
  body: RecordStaffCheckRequest,
): Promise<StaffCheckOutcome> {
  const { caller, tenantId } = write;
  const context = tenantContext(caller, tenantId);
  const problem = staffCheckProblem(body);
  if (problem !== null) throw new UnprocessableEntityException({ code: problem });
  const memberships = await withTransactionContext(db, context, (tx) =>
    currentStaffMembershipIds(tx, tenantId),
  );
  if (!memberships.includes(body.membershipId)) {
    throw new UnprocessableEntityException({ code: 'franchise.staff_check_membership_unknown' });
  }
  // Nobody records a check of their own training or background (security
  // review of task 21; four eyes).
  // The submitted membership itself, whatever its status: a caller with
  // several memberships is refused for each of them (commit security
  // review); the database refuses the same (core.membership_is_callers()).
  const own = await withTransactionContext(db, context, (tx) =>
    membershipBelongsTo(tx, tenantId, body.membershipId, caller.personId),
  );
  if (own) {
    throw new ForbiddenException({ code: 'franchise.staff_check_own_membership' });
  }
  if (body.evidenceFileId !== undefined) {
    await assertCheckedFile(db, context, tenantId, body.evidenceFileId, 'franchise.staff_check');
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome,
                checked_on, expires_on, evidence_file_id, reason_code, recorded_by)
              VALUES (${tenantId}::uuid, ${body.membershipId}::uuid, ${body.kind}, ${body.outcome},
                      ${body.checkedOn}::date, ${body.expiresOn ?? null}::date,
                      ${body.evidenceFileId ?? null}::uuid, ${body.reasonCode ?? null},
                      ${caller.personId}::uuid)
              RETURNING id::text`,
        );
        const id = result.rows[0]!.id;
        await auditStep(tx, {
          tenantId,
          personId: caller.personId,
          action: 'franchise.staff_check.recorded',
          targetType: 'franchise.staff_check',
          targetId: id,
          route: write.idempotency.route,
          reasonCode: body.reasonCode,
        });
        return {
          result: { statusCode: 201, resourceType: 'franchise.staff_check', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'franchise' },
    ),
  );
  return { outcome, list: await listStaffChecks(db, caller, tenantId) };
}
