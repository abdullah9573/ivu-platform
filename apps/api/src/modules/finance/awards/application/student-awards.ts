import type { RequestStudentAwardRequest, StudentAward } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  auditFinanceWrite,
  financeRead,
  financeWrite,
  isoOrNull,
  notFound,
  refusalsMapped,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { requireBillableStudent } from '../../shared/application/billed-student.js';

// Student awards: scholarships, waivers and discounts (Milestone 1 task 18;
// CMS-FIN-01; database design D16). One person requests an award on an
// approved fee version; a second person approves or rejects it after a
// fresh step-up sign-in. The guard trigger sets both actors from the
// context and refuses a self-approval, and an award requested or decided by
// the student it benefits; an approved award reduces one line
// of an invoice of that student, version and fee kind (invoice guard).
// No AI agent requests or approves an award (person-only writes, SRS §18).

interface AwardRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  student_person_id: string;
  fee_tenant_id: string;
  fee_schedule_version_id: string;
  kind: StudentAward['kind'];
  applies_to_kind: string;
  amount_minor: string | null;
  currency: string | null;
  percent_bp: number | null;
  reason_code: string;
  status: StudentAward['status'];
  requested_by: string;
  decided_by: string | null;
  decided_at_ms: number | null;
  decision_reason_code: string | null;
}

async function readAwardIn(
  tx: ContextTransaction,
  tenantId: string,
  awardId: string,
): Promise<StudentAward | undefined> {
  const result = await tx.execute<AwardRow>(
    sql`SELECT a.id::text, a.tenant_id::text, a.student_person_id::text, a.fee_tenant_id::text,
               a.fee_schedule_version_id::text, a.kind, a.applies_to_kind,
               a.amount_minor::text, a.currency, a.percent_bp, a.reason_code, a.status,
               a.requested_by::text, a.decided_by::text,
               (extract(epoch FROM a.decided_at) * 1000)::float8 AS decided_at_ms,
               a.decision_reason_code
          FROM finance.student_awards a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${awardId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    studentPersonId: row.student_person_id,
    feeTenantId: row.fee_tenant_id,
    feeScheduleVersionId: row.fee_schedule_version_id,
    kind: row.kind,
    appliesToKind: row.applies_to_kind,
    amountMinor: row.amount_minor,
    currency: row.currency,
    percentBp: row.percent_bp,
    reasonCode: row.reason_code,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at_ms),
    decisionReasonCode: row.decision_reason_code,
  };
}

/** Reads one award of the book. */
export async function readStudentAward(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  awardId: string,
): Promise<StudentAward> {
  const award = await financeRead(db, caller, (tx) => readAwardIn(tx, tenantId, awardId));
  if (award === undefined) throw notFound();
  return award;
}

/** A created, decided or replayed award. */
export interface StudentAwardOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly award: StudentAward;
}

/**
 * Requests an award. A fixed amount takes the fee version's currency (the
 * database refuses a version that is not approved or not visible to the
 * caller).
 */
export async function requestStudentAward(
  db: Database,
  request: FinanceWriteRequest,
  body: RequestStudentAwardRequest,
): Promise<StudentAwardOutcome> {
  // The book awards only its own students (task 28b), asked of sis before
  // anything is written.
  await refusalsMapped(() =>
    requireBillableStudent(
      db,
      request,
      body.studentPersonId,
      body.feeTenantId,
      'finance.student_award.request',
    ),
  );
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.student_award' },
    async (tx) => {
      const version = await tx.execute<{ currency: string }>(
        sql`SELECT v.currency FROM finance.fee_schedule_versions v
             WHERE v.tenant_id = ${body.feeTenantId}::uuid
               AND v.id = ${body.feeScheduleVersionId}::uuid`,
      );
      const currency = version.rows[0]?.currency;
      if (currency === undefined) throw notFound();
      // The student stays a loose person reference (D9); sis answered above
      // that the book may award them (task 28b).
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.student_awards
              (tenant_id, student_person_id, fee_tenant_id, fee_schedule_version_id, kind,
               applies_to_kind, amount_minor, currency, percent_bp, reason_code)
            VALUES (${request.tenantId}::uuid, ${body.studentPersonId}::uuid,
                    ${body.feeTenantId}::uuid, ${body.feeScheduleVersionId}::uuid, ${body.kind},
                    ${body.appliesToKind}, ${body.amountMinor ?? null}::bigint,
                    ${body.amountMinor === undefined ? null : currency},
                    ${body.percentBp ?? null}::integer, ${body.reasonCode})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.student_award.requested',
        targetType: 'finance.student_award',
        targetId: id,
        reasonCode: body.reasonCode,
        subjectPersonId: body.studentPersonId,
      });
      return { id, value: undefined };
    },
  );
  return {
    outcome,
    award: await readStudentAward(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/**
 * Approves or rejects a requested award; the guard refuses the requester
 * (CMS-FIN-01, D16) and any other step.
 */
export async function decideStudentAward(
  db: Database,
  request: FinanceWriteRequest,
  awardId: string,
  decision: 'approved' | 'rejected',
  reasonCode?: string,
): Promise<StudentAwardOutcome> {
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.student_award' },
    async (tx) => {
      const updated = await tx.execute<{ student: string }>(
        sql`UPDATE finance.student_awards a
               SET status = ${decision}, decision_reason_code = ${reasonCode ?? null}
             WHERE a.tenant_id = ${request.tenantId}::uuid AND a.id = ${awardId}::uuid
            RETURNING a.student_person_id::text AS student`,
      );
      const student = updated.rows[0]?.student;
      if (student === undefined) throw notFound();
      await auditFinanceWrite(tx, request, {
        action: `finance.student_award.${decision}`,
        targetType: 'finance.student_award',
        targetId: awardId,
        subjectPersonId: student,
        ...(reasonCode === undefined ? {} : { reasonCode }),
      });
      return { id: awardId, value: undefined };
    },
  );
  return {
    outcome,
    award: await readStudentAward(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}
