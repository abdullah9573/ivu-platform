import { NotFoundException } from '@nestjs/common';
import type {
  AppealGrounds,
  AppealOutcomeReason,
  ApplicationDecisionReason,
  ApplicationStatus,
  OfferConditionCode,
  OfferStatus,
  OfferWithdrawalReason,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import type { WaiverStepFacts } from '../domain/waiver-rules.js';

// The rows of one application's offer case, as the caller's RLS shows them
// (Milestone 1 tasks 27 and 27b).

/** The submitted application an offer step is about. */
export interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
  status: ApplicationStatus;
}

/** The submitted application as the caller's RLS shows it, or 404. */
export async function applicationFacts(
  tx: ContextTransaction,
  applicationId: string,
  filter: { readonly handlingTenantId?: string; readonly personId?: string },
): Promise<ApplicationFacts> {
  const result = await tx.execute<ApplicationFacts>(
    sql`SELECT a.id::text, a.application_number, a.person_id::text,
               a.handling_tenant_id::text, a.status
          FROM admissions.applications a
         WHERE a.id = ${applicationId}::uuid AND a.submitted_at IS NOT NULL
           AND a.status <> 'withdrawn'
           ${filter.handlingTenantId === undefined ? sql`` : sql`AND a.handling_tenant_id = ${filter.handlingTenantId}::uuid`}
           ${filter.personId === undefined ? sql`` : sql`AND a.person_id = ${filter.personId}::uuid`}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

/** One staff decision on the application. */
export interface DecisionRow extends Record<string, unknown> {
  id: string;
  from_status: ApplicationStatus;
  to_status: 'under_review' | 'waitlisted' | 'rejected';
  reason_code: ApplicationDecisionReason;
  decided_by: string;
  acting_tenant_id: string;
  created_at: string | Date;
}

/** One offer of the application. */
export interface OfferRow extends Record<string, unknown> {
  id: string;
  kind: 'conditional' | 'unconditional';
  status: OfferStatus;
  issued_at: string | Date;
  expires_at: string | Date;
  decided_at: string | Date | null;
  decided_by: string | null;
  issued_by: string;
  withdrawal_reason_code: OfferWithdrawalReason | null;
  program_authorization_id: string;
  accepted_authorization_id: string | null;
}

/** One condition of an offer. */
export interface ConditionRow extends Record<string, unknown> {
  id: string;
  offer_id: string;
  code: OfferConditionCode;
  status: 'pending' | 'met' | 'failed';
  method: 'document' | 'video_call' | 'post' | 'waiver' | null;
  document_id: string | null;
  decided_by: string | null;
  decided_at: string | Date | null;
}

/** One step of a condition waiver (task 27b). */
export interface WaiverStepRow extends Record<string, unknown> {
  id: string;
  condition_id: string;
  step: WaiverStepFacts['step'];
  reason_code: string;
  decided_by: string;
  created_at: string | Date;
  program_authorization_id: string | null;
}

/** One appeal of a decision. */
export interface AppealRow extends Record<string, unknown> {
  id: string;
  decision_id: string;
  grounds_code: AppealGrounds;
  status: 'submitted' | 'first_upheld' | 'upheld' | 'dismissed';
  first_upheld_by: string | null;
  filed_at: string | Date;
  decided_at: string | Date | null;
  decided_by: string | null;
  outcome_reason_code: AppealOutcomeReason | null;
}

/** Every row of one application's offer case. */
export interface CaseRows {
  readonly decisions: DecisionRow[];
  readonly offers: OfferRow[];
  readonly conditions: ConditionRow[];
  readonly appeals: AppealRow[];
  /** Waiver steps, by condition then chain order; empty in the applicant's view. */
  readonly waiverSteps: WaiverStepRow[];
}

/**
 * Every decision, offer, condition, appeal and (for staff; RLS hides them
 * from the applicant) waiver step of one application (bounded by the
 * definers).
 */
export async function caseRows(tx: ContextTransaction, applicationId: string): Promise<CaseRows> {
  const decisions = await tx.execute<DecisionRow>(
    sql`SELECT d.id::text, d.from_status, d.to_status, d.reason_code, d.decided_by::text,
               d.acting_tenant_id::text, d.created_at
          FROM admissions.application_decisions d
         WHERE d.application_id = ${applicationId}::uuid
         ORDER BY d.created_at, d.id
         LIMIT 100`,
  );
  const offers = await tx.execute<OfferRow>(
    sql`SELECT o.id::text, o.kind, o.status, o.issued_at, o.expires_at, o.decided_at,
               o.decided_by::text, o.issued_by::text, o.withdrawal_reason_code,
               o.program_authorization_id::text, o.accepted_authorization_id::text
          FROM admissions.offers o
         WHERE o.application_id = ${applicationId}::uuid
         ORDER BY o.issued_at, o.id
         LIMIT 20`,
  );
  const conditions = await tx.execute<ConditionRow>(
    sql`SELECT c.id::text, c.offer_id::text, c.code, c.status, c.method, c.document_id::text,
               c.decided_by::text, c.decided_at
          FROM admissions.offer_conditions c
          JOIN admissions.offers o ON o.id = c.offer_id
         WHERE o.application_id = ${applicationId}::uuid
         ORDER BY c.created_at, c.id
         LIMIT 100`,
  );
  const appeals = await tx.execute<AppealRow>(
    sql`SELECT p.id::text, p.decision_id::text, p.grounds_code, p.status,
               p.first_upheld_by::text, p.filed_at, p.decided_at, p.decided_by::text,
               p.outcome_reason_code
          FROM admissions.decision_appeals p
         WHERE p.application_id = ${applicationId}::uuid
         ORDER BY p.filed_at, p.id
         LIMIT 100`,
  );
  // At most three steps for each of an application's conditions.
  const waiverSteps = await tx.execute<WaiverStepRow>(
    sql`SELECT d.id::text, d.condition_id::text, d.step, d.reason_code, d.decided_by::text,
               d.created_at, d.program_authorization_id::text
          FROM admissions.condition_waiver_decisions d
         WHERE d.application_id = ${applicationId}::uuid
         ORDER BY d.condition_id, d.sequence_no
         LIMIT 300`,
  );
  return {
    decisions: decisions.rows,
    offers: offers.rows,
    conditions: conditions.rows,
    appeals: appeals.rows,
    waiverSteps: waiverSteps.rows,
  };
}

/**
 * Whether the viewer took any decision on the application's record
 * (Decisions 50): the appeal definer refuses such a person; the view only
 * hides the action from them.
 */
export async function tookEarlierDecision(
  tx: ContextTransaction,
  applicationId: string,
  personId: string,
): Promise<boolean> {
  const result = await tx.execute<{ took: boolean }>(
    sql`SELECT (EXISTS (SELECT 1 FROM admissions.application_decisions d
                         WHERE d.application_id = ${applicationId}::uuid
                           AND d.decided_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.eligibility_decisions d
                            WHERE d.application_id = ${applicationId}::uuid
                              AND d.decided_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.eligibility_checks c
                            WHERE c.application_id = ${applicationId}::uuid
                              AND c.recorded_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.identity_confirmations c
                            WHERE c.application_id = ${applicationId}::uuid
                              AND c.confirmed_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.offers o
                            WHERE o.application_id = ${applicationId}::uuid
                              AND (o.issued_by = ${personId}::uuid
                                   OR o.decided_by = ${personId}::uuid))
                OR EXISTS (SELECT 1 FROM admissions.offer_conditions c
                             JOIN admissions.offers o ON o.id = c.offer_id
                            WHERE o.application_id = ${applicationId}::uuid
                              AND c.decided_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions w
                            WHERE w.application_id = ${applicationId}::uuid
                              AND w.decided_by = ${personId}::uuid)
                OR EXISTS (SELECT 1 FROM admissions.decision_appeals p
                            WHERE p.application_id = ${applicationId}::uuid
                              AND p.status IN ('upheld', 'dismissed')
                              AND (p.first_upheld_by = ${personId}::uuid
                                   OR p.decided_by = ${personId}::uuid))) AS took`,
  );
  return result.rows[0]?.took === true;
}
