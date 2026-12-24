import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type {
  ApplicantOffersView,
  ApplicationDecisionReason,
  ApplicationStatus,
  AppealGrounds,
  AppealOutcomeReason,
  ConditionWaiverDecisionReason,
  ConditionWaiverPage,
  ConditionWaiverRequestReason,
  DecideApplicationRequest,
  DecideConditionWaiverRequest,
  DecideAppealRequest,
  DecideOfferConditionRequest,
  DecisionAppealPage,
  IssueOfferRequest,
  OfferConditionCode,
  OfferStatus,
  OfferWithdrawalReason,
  RejectionReason,
  RequestConditionWaiverRequest,
  RespondToOfferRequest,
  StaffConditionWaiver,
  StaffOffersView,
  WithdrawOfferRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  checkEnrollmentGate,
  DELIVERY_MODES,
  type DeliveryMode,
} from '../../../compliance/index.js';
import { tryEnrollAcceptedApplication } from '../../../sis/index.js';
import { applicantGateCode } from '../../applications/domain/application-rules.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import { readOfferBlockers } from '../../eligibility/application/eligibility.js';
import {
  allowedApplicantActions,
  allowedStaffActions,
  appealOpenUntil,
  type OfferStaffViewer,
} from '../domain/offer-rules.js';
import { conditionViewStatus, waiverStatus, type WaiverStepFacts } from '../domain/waiver-rules.js';
import { offerProblem } from './offer-errors.js';

// Offers, waitlisting, rejections and decision appeals (Milestone 1 task 27;
// SRS CMS-ADM-04; milestone Q-16, Decisions 17, 50, 51; migrations
// 20261224200000 to 20261224200400; decision log 2026-12-24).
//
// Every write is one definer of fn_admissions_offers, which checks the
// caller's permission and the record again in the database: an offer only
// while admissions.offer_blockers() is empty (eligible and identity
// confirmed), an answer only by the applicant before the offer expires, a
// waitlisting only by staff (Decisions 17), an appeal decided only by an HQ
// admissions officer who took no earlier decision on the application
// (Decisions 50). The enrollment gate (task 16) runs before an offer, an
// acceptance and an upheld appeal, in its own transactions (D9), and the
// write keeps the authorization it allowed. Once the application is
// accepted with every condition met, the student record follows (task 28,
// CMS-ADM-05): after an acceptance and after a condition found met, in
// transactions of their own, sis.enroll_accepted_application() makes the
// student once; a failure there never changes this step's answer, and the
// worker's sis-enrollments sweep repeats it. Every transition queues its
// applicant notice in the same transaction; the worker publishes it
// (applicant-notices.ts). No AI reads or decides anything here (AGENTS.md
// section 4).
//
// Condition waivers (Milestone 1 task 27b; Decisions 55; owner decision
// 2026-12-24; migration 20261230200100): the counsellor requests one for a
// pending condition; two different HQ admissions officers approve it
// (`admissions.eligibility_exception.decide`, step-up), the second with the
// gate's authorization; the condition is then met by `waiver` and, as after
// a condition found met, the student record follows (task 28).

const offersLogger = new Logger('Admissions');

/** A staff member and their server-side scope (loadCallerAccess). */
export interface OfferStaffCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What a counsellor's write needs from the request, all from the server side. */
export interface TenantOfferWrite {
  readonly caller: OfferStaffCaller;
  /** The handling tenant the route names. */
  readonly tenantId: string;
  readonly idempotency: IdempotencyRequest;
}

/** What an HQ officer's write needs from the request, all from the server side. */
export interface HqOfferWrite {
  readonly caller: OfferStaffCaller;
  readonly idempotency: IdempotencyRequest;
}

/** The signed-in applicant (the controller checked the applicant client). */
export interface OfferApplicantCaller {
  readonly personId: string;
}

/** What an applicant's write needs from the request, all from the server side. */
export interface ApplicantOfferWrite {
  readonly caller: OfferApplicantCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the staff view as it now stands. */
export interface StaffOffersOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly view: StaffOffersView;
}

/** A write's outcome and the applicant view as it now stands. */
export interface ApplicantOffersOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly view: ApplicantOffersView;
}

/** A clock, so tests never depend on the real date (tests rule). */
export type OfferClock = () => Date;

const systemClock: OfferClock = () => new Date();

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** The counsellor's transaction: the path's tenant only (TEN-01). */
function tenantContext(caller: OfferStaffCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ officer's transaction: the caller's whole scope, so an HQ role that
 * inherits down reads every franchise's applications (as eligibility does);
 * the definers check that HQ itself is in it.
 */
function hqContext(caller: OfferStaffCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The applicant's transaction: no tenant scope, their own rows only (self policies). */
function selfContext(caller: OfferApplicantCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/** The worker's transaction for applicant notices and expiries (HQ owns the record). */
const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function auditRoute(request: IdempotencyRequest): string {
  // The audit column takes the route template only, without the method.
  return request.route.replace(/^[A-Z]+ /, '');
}

/** An audit target of an offer step. */
interface AuditTarget {
  readonly type: string;
  readonly id: string;
}

async function auditOffer(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly actor: { readonly type: 'person'; readonly id: string } | { readonly type: 'system' };
    readonly action: string;
    readonly applicationId: string;
    readonly route?: string;
    readonly reasonCode?: string;
    /** Another target than the application (a condition waiver, task 27b). */
    readonly target?: AuditTarget;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: input.actor.type === 'person' ? input.actor : { type: 'system', id: null },
    target: input.target ?? { type: 'admissions.application', id: input.applicationId },
    ...(input.route === undefined ? {} : { route: input.route }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw offerProblem(error);
  }
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface ApplicationFacts extends Record<string, unknown> {
  id: string;
  application_number: string;
  person_id: string;
  handling_tenant_id: string;
  status: ApplicationStatus;
}

/** The submitted application as the caller's RLS shows it, or 404. */
async function applicationFacts(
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

interface DecisionRow extends Record<string, unknown> {
  id: string;
  from_status: ApplicationStatus;
  to_status: 'under_review' | 'waitlisted' | 'rejected';
  reason_code: ApplicationDecisionReason;
  decided_by: string;
  acting_tenant_id: string;
  created_at: string | Date;
}

interface OfferRow extends Record<string, unknown> {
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

interface ConditionRow extends Record<string, unknown> {
  id: string;
  offer_id: string;
  code: OfferConditionCode;
  status: 'pending' | 'met' | 'failed';
  method: 'document' | 'video_call' | 'post' | 'waiver' | null;
  document_id: string | null;
  decided_by: string | null;
  decided_at: string | Date | null;
}

interface WaiverStepRow extends Record<string, unknown> {
  id: string;
  condition_id: string;
  step: WaiverStepFacts['step'];
  reason_code: string;
  decided_by: string;
  created_at: string | Date;
  program_authorization_id: string | null;
}

interface AppealRow extends Record<string, unknown> {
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

interface CaseRows {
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
async function caseRows(tx: ContextTransaction, applicationId: string): Promise<CaseRows> {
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
 * Whether an offer can still take a waiver: accepted, or issued and inside
 * its response window (admissions.assert_waivable(); an expired offer the
 * worker has not swept yet is not live).
 */
function isLiveOffer(offer: OfferRow | undefined, now: Date): boolean {
  if (offer?.status === 'accepted') return true;
  return (
    offer?.status === 'issued' &&
    new Date(offer.expires_at as string | Date).getTime() > now.getTime()
  );
}

/** The waivers of one application, one per condition with a request, in request order. */
function conditionWaivers(rows: CaseRows, now: Date): StaffConditionWaiver[] {
  const byCondition = new Map<string, WaiverStepRow[]>();
  for (const step of rows.waiverSteps) {
    const steps = byCondition.get(step.condition_id) ?? [];
    steps.push(step);
    byCondition.set(step.condition_id, steps);
  }
  const waivers: StaffConditionWaiver[] = [];
  for (const [conditionId, steps] of byCondition) {
    const request = steps.find((step) => step.step === 'requested');
    const condition = rows.conditions.find((row) => row.id === conditionId);
    if (request === undefined || condition === undefined) continue;
    const offer = rows.offers.find((row) => row.id === condition.offer_id);
    const first = steps.find((step) => step.step === 'first_approval');
    const final = steps.find((step) => step.step === 'approved' || step.step === 'refused');
    waivers.push({
      id: request.id,
      offerId: condition.offer_id,
      conditionId,
      conditionCode: condition.code,
      status: waiverStatus(
        steps.map((step) => ({ step: step.step, decidedBy: step.decided_by })),
        condition.status === 'pending',
        isLiveOffer(offer, now),
      ),
      requestReasonCode: request.reason_code as ConditionWaiverRequestReason,
      requestedBy: request.decided_by,
      requestedAt: iso(request.created_at),
      firstApprovedBy: first?.decided_by ?? null,
      firstApprovalReasonCode: (first?.reason_code ?? null) as ConditionWaiverDecisionReason | null,
      decidedBy: final?.decided_by ?? null,
      decidedAt: final === undefined ? null : iso(final.created_at),
      outcomeReasonCode: (final?.reason_code ?? null) as ConditionWaiverDecisionReason | null,
      programAuthorizationId: final?.program_authorization_id ?? null,
    });
  }
  return waivers.sort(
    (a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id),
  );
}

/** Pending conditions of live offers that have no waiver yet (one waiver per condition). */
function waivableConditions(rows: CaseRows, now: Date): number {
  const waived = new Set(rows.waiverSteps.map((step) => step.condition_id));
  return rows.conditions.filter(
    (condition) =>
      condition.status === 'pending' &&
      !waived.has(condition.id) &&
      isLiveOffer(
        rows.offers.find((offer) => offer.id === condition.offer_id),
        now,
      ),
  ).length;
}

function offerFacts(rows: CaseRows) {
  return rows.offers.map((offer) => ({
    status: offer.status,
    expiresAt: new Date(offer.expires_at as string | Date),
    issuedBy: offer.issued_by,
    decidedBy: offer.decided_by,
    pendingConditions: rows.conditions.filter(
      (condition) => condition.offer_id === offer.id && condition.status === 'pending',
    ).length,
    failedConditions: rows.conditions.filter(
      (condition) => condition.offer_id === offer.id && condition.status === 'failed',
    ).length,
  }));
}

function decisionFacts(rows: CaseRows) {
  return rows.decisions.map((decision) => ({
    id: decision.id,
    toStatus: decision.to_status,
    decidedBy: decision.decided_by,
    createdAt: new Date(decision.created_at as string | Date),
  }));
}

function appealFacts(rows: CaseRows) {
  return rows.appeals.map((appeal) => ({
    decisionId: appeal.decision_id,
    status: appeal.status,
    firstUpheldBy: appeal.first_upheld_by,
  }));
}

/**
 * Whether the viewer took any decision on the application's record
 * (Decisions 50): the appeal definer refuses such a person; the view only
 * hides the action from them.
 */
async function tookEarlierDecision(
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

// ---------------------------------------------------------------------------
// The read views
// ---------------------------------------------------------------------------

async function staffViewIn(
  tx: ContextTransaction,
  viewer: OfferStaffViewer,
  viewerId: string,
  applicationId: string,
  handlingTenantId: string | null,
): Promise<StaffOffersView> {
  const application = await applicationFacts(
    tx,
    applicationId,
    handlingTenantId === null ? {} : { handlingTenantId },
  );
  const rows = await caseRows(tx, applicationId);
  const blockers = await readOfferBlockers(tx, applicationId);
  const independent =
    viewer === 'hq_officer' ? !(await tookEarlierDecision(tx, applicationId, viewerId)) : false;
  const now = new Date();
  const waivers = conditionWaivers(rows, now);
  return {
    applicationId: application.id,
    applicationNumber: application.application_number,
    handlingTenantId: application.handling_tenant_id,
    applicationStatus: application.status,
    offerBlockers: blockers,
    decisions: rows.decisions.map((row) => ({
      id: row.id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      reasonCode: row.reason_code,
      createdAt: iso(row.created_at),
      decidedBy: row.decided_by,
      actingTenantId: row.acting_tenant_id,
    })),
    offers: rows.offers.map((offer) => ({
      id: offer.id,
      kind: offer.kind,
      status: offer.status,
      issuedAt: iso(offer.issued_at),
      expiresAt: iso(offer.expires_at),
      decidedAt: isoOrNull(offer.decided_at),
      withdrawalReasonCode: offer.withdrawal_reason_code,
      issuedBy: offer.issued_by,
      decidedBy: offer.decided_by,
      programAuthorizationId: offer.program_authorization_id,
      acceptedAuthorizationId: offer.accepted_authorization_id,
      conditions: rows.conditions
        .filter((condition) => condition.offer_id === offer.id)
        .map((condition) => ({
          id: condition.id,
          code: condition.code,
          status: conditionViewStatus(condition.status, condition.method),
          method: condition.method,
          documentId: condition.document_id,
          decidedAt: isoOrNull(condition.decided_at),
          decidedBy: condition.decided_by,
        })),
    })),
    appeals: rows.appeals.map((appeal) => ({
      id: appeal.id,
      decisionId: appeal.decision_id,
      groundsCode: appeal.grounds_code,
      status: appeal.status,
      filedAt: iso(appeal.filed_at),
      decidedAt: isoOrNull(appeal.decided_at),
      outcomeReasonCode: appeal.outcome_reason_code,
      firstUpheldBy: appeal.first_upheld_by,
      decidedBy: appeal.decided_by,
    })),
    conditionWaivers: waivers,
    allowedActions: allowedStaffActions({
      viewer,
      viewerId,
      applicantId: application.person_id,
      status: application.status,
      offerBlocked: blockers.length > 0,
      offers: offerFacts(rows),
      appeals: appealFacts(rows),
      independent,
      waivers: waivers.map((waiver) => ({
        status: waiver.status,
        requestedBy: waiver.requestedBy,
        firstApprovedBy: waiver.firstApprovedBy,
      })),
      waivableConditions: waivableConditions(rows, now),
    }),
  };
}

async function applicantViewIn(
  tx: ContextTransaction,
  caller: OfferApplicantCaller,
  applicationId: string,
  now: Date,
): Promise<ApplicantOffersView> {
  const application = await applicationFacts(tx, applicationId, { personId: caller.personId });
  const rows = await caseRows(tx, applicationId);
  const appealUntil = appealOpenUntil({
    status: application.status,
    decisions: decisionFacts(rows),
    appeals: appealFacts(rows),
  });
  // The applicant reads what was decided and why, never who decided it
  // (data minimisation).
  return {
    applicationId: application.id,
    applicationNumber: application.application_number,
    applicationStatus: application.status,
    decisions: rows.decisions.map((row) => ({
      id: row.id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      reasonCode: row.reason_code,
      createdAt: iso(row.created_at),
    })),
    offers: rows.offers.map((offer) => ({
      id: offer.id,
      kind: offer.kind,
      status: offer.status,
      issuedAt: iso(offer.issued_at),
      expiresAt: iso(offer.expires_at),
      decidedAt: isoOrNull(offer.decided_at),
      withdrawalReasonCode: offer.withdrawal_reason_code,
      conditions: rows.conditions
        .filter((condition) => condition.offer_id === offer.id)
        .map((condition) => ({
          id: condition.id,
          code: condition.code,
          status: conditionViewStatus(condition.status, condition.method),
          method: condition.method,
          documentId: condition.document_id,
          decidedAt: isoOrNull(condition.decided_at),
        })),
    })),
    appeals: rows.appeals.map((appeal) => ({
      id: appeal.id,
      decisionId: appeal.decision_id,
      groundsCode: appeal.grounds_code,
      // A first approval is not a decision yet (owner decision 2026-12-24).
      status: appeal.status === 'first_upheld' ? 'submitted' : appeal.status,
      filedAt: iso(appeal.filed_at),
      decidedAt: isoOrNull(appeal.decided_at),
      outcomeReasonCode: appeal.outcome_reason_code,
    })),
    appealOpenUntil:
      appealUntil !== null && appealUntil.getTime() > now.getTime()
        ? appealUntil.toISOString()
        : null,
    allowedActions: allowedApplicantActions({
      status: application.status,
      offers: offerFacts(rows),
      appealUntil,
      now,
    }),
  };
}

/** The offers view of one application the path's tenant handles (the counsellor). */
export async function readTenantOffers(
  db: Database,
  caller: OfferStaffCaller,
  tenantId: string,
  applicationId: string,
): Promise<StaffOffersView> {
  return withTransactionContext(db, tenantContext(caller, tenantId), (tx) =>
    staffViewIn(tx, 'counsellor', caller.personId, applicationId, tenantId),
  );
}

/** The offers view of one application, as the HQ admissions officer reads it. */
export async function readHqOffers(
  db: Database,
  caller: OfferStaffCaller,
  applicationId: string,
): Promise<StaffOffersView> {
  return withTransactionContext(db, hqContext(caller), (tx) =>
    staffViewIn(tx, 'hq_officer', caller.personId, applicationId, null),
  );
}

/** The offers view of the applicant's own application (404 for anyone else's). */
export async function readOwnOffers(
  db: Database,
  caller: OfferApplicantCaller,
  applicationId: string,
  now: OfferClock = systemClock,
): Promise<ApplicantOffersView> {
  return withTransactionContext(db, selfContext(caller), (tx) =>
    applicantViewIn(tx, caller, applicationId, now()),
  );
}

// ---------------------------------------------------------------------------
// The enrollment gate (task 16)
// ---------------------------------------------------------------------------

/**
 * The student record after an acceptance or a condition met (task 28): the
 * application's gate facts as the caller may read them, then the sis step,
 * which answers "not ready" (a condition pending, a check not passed) or
 * creates the student once. Never fails the caller's own step.
 */
async function enrollWhenReady(
  db: Database,
  context: TransactionContext,
  actorId: string,
  applicationId: string,
): Promise<void> {
  try {
    const facts = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{
        handling_tenant_id: string;
        program_version_id: string;
        country_code: string;
        delivery_mode: string;
      }>(
        sql`SELECT f.handling_tenant_id::text, f.program_version_id::text, f.country_code,
                   f.delivery_mode
              FROM admissions.application_gate_facts(${applicationId}::uuid) f`,
      );
      return result.rows[0];
    });
    if (facts === undefined) return;
    if (!(DELIVERY_MODES as readonly string[]).includes(facts.delivery_mode)) return;
    await tryEnrollAcceptedApplication(
      db,
      { context, actor: { type: 'person', id: actorId } },
      applicationId,
      {
        tenantId: facts.handling_tenant_id,
        programVersionId: facts.program_version_id,
        countryCode: facts.country_code,
        deliveryMode: facts.delivery_mode as DeliveryMode,
      },
    );
  } catch {
    // The caller's step has committed; the worker's sis-enrollments sweep
    // repeats the enrollment (task 28).
    offersLogger.warn({ code: 'admissions.enrollment_deferred' }, 'Enrollment deferred');
  }
}

/**
 * The gate for the application's program in its market, by its handling
 * tenant (REG-01, REG-02, HEF-01; no override, OPS-03), before an offer, an
 * acceptance or an upheld appeal. A refusal is audited by the gate; staff
 * get its code (they may know why their own sale is closed), the applicant
 * one of three coarse codes (task 24's rule).
 */
async function gateAuthorization(
  db: Database,
  context: TransactionContext,
  actorId: string,
  applicationId: string,
  audience: 'staff' | 'applicant',
): Promise<string> {
  const facts = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      handling_tenant_id: string;
      program_version_id: string;
      country_code: string;
      delivery_mode: 'online' | 'support_centre' | 'hybrid';
    }>(
      sql`SELECT f.handling_tenant_id::text, f.program_version_id::text, f.country_code,
                 f.delivery_mode
            FROM admissions.application_gate_facts(${applicationId}::uuid) f`,
    );
    return result.rows[0];
  });
  if (facts === undefined) throw new NotFoundException();
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: actorId } },
    catalogGateRequest({
      tenantId: facts.handling_tenant_id,
      programVersionId: facts.program_version_id,
      countryCode: facts.country_code,
      deliveryMode: facts.delivery_mode,
    }),
  );
  if (!decision.allowed) {
    throw new ConflictException({
      code: audience === 'staff' ? decision.reasonCode : applicantGateCode(decision.reasonCode),
    });
  }
  return decision.programAuthorizationId;
}

/** Whether this idempotency key was already used: a replay is answered from it, without the gate. */
async function isReplay(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
  idempotency: IdempotencyRequest,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const found = await tx.execute<{ replay: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM admissions.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${personId}::uuid
                            AND k.key = ${idempotency.key}) AS replay`,
    );
    return found.rows[0]?.replay === true;
  });
}

/** Runs one step idempotently with its audit event; returns the outcome. */
async function idempotentStep(
  db: Database,
  context: TransactionContext,
  input: {
    readonly keyTenantId: string;
    readonly personId: string;
    readonly idempotency: IdempotencyRequest;
    readonly auditTenantId: string;
    readonly applicationId: string;
    /** The audit action, or a function that reads it after the step (an appeal's first approval). */
    readonly action: string | ((tx: ContextTransaction) => Promise<string>);
    readonly reasonCode?: string;
    /** Runs first in the transaction, for example the path's tenant check. */
    readonly before?: (tx: ContextTransaction) => Promise<void>;
    /** The audit target from the step's result id, when it is not the application. */
    readonly auditTarget?: (id: string) => AuditTarget;
  },
  step: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...input.idempotency, tenantId: input.keyTenantId, principalId: input.personId },
      async (tx) => {
        await input.before?.(tx);
        const id = await step(tx);
        await auditOffer(tx, {
          tenantId: input.auditTenantId,
          actor: { type: 'person', id: input.personId },
          action: typeof input.action === 'string' ? input.action : await input.action(tx),
          applicationId: input.applicationId,
          route: auditRoute(input.idempotency),
          ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
          ...(input.auditTarget === undefined ? {} : { target: input.auditTarget(id) }),
        });
        return {
          result: { statusCode: 200, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
}

async function selectId(tx: ContextTransaction, query: ReturnType<typeof sql>): Promise<string> {
  const result = await tx.execute<{ id: string }>(query);
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error('admissions.step_result_invalid');
  return id;
}

// ---------------------------------------------------------------------------
// Counsellor writes
// ---------------------------------------------------------------------------

async function counsellorStep(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  action: string,
  reasonCode: string | undefined,
  step: (tx: ContextTransaction) => Promise<string>,
  context: TransactionContext = tenantContext(write.caller, write.tenantId),
  auditTarget?: (id: string) => AuditTarget,
): Promise<StaffOffersOutcome> {
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: write.tenantId,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: write.tenantId,
      applicationId,
      action,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      // The path's tenant must be the handling tenant (404 otherwise).
      before: async (tx) => {
        await applicationFacts(tx, applicationId, { handlingTenantId: write.tenantId });
      },
      ...(auditTarget === undefined ? {} : { auditTarget }),
    },
    step,
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'counsellor', write.caller.personId, applicationId, write.tenantId),
  );
  return { outcome, view };
}

/**
 * The counsellor starts the review, waitlists or rejects (CMS-ADM-04): the
 * database checks the status step and that the reason fits the record.
 * Only staff waitlist (Decisions 17).
 */
export async function decideApplication(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  body: DecideApplicationRequest,
): Promise<StaffOffersOutcome> {
  const reasonCode = body.toStatus === 'under_review' ? null : body.reasonCode;
  return counsellorStep(
    db,
    write,
    applicationId,
    `admissions.application.${body.toStatus}`,
    reasonCode ?? undefined,
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.decide_application(${applicationId}::uuid, ${body.toStatus},
                 ${reasonCode}::text)::text AS id`,
      ),
  );
}

/**
 * The counsellor issues an offer: the gate first (its authorization is kept
 * with the offer), then admissions.issue_offer() refuses it while
 * admissions.offer_blockers() is not empty (Decisions 51).
 */
export async function issueOffer(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  body: IssueOfferRequest,
): Promise<StaffOffersOutcome> {
  const context = tenantContext(write.caller, write.tenantId);
  // A replay is answered from its key below, without a second gate check.
  const replay = await isReplay(
    db,
    context,
    write.tenantId,
    write.caller.personId,
    write.idempotency,
  );
  const authorizationId = replay
    ? null
    : await gateAuthorization(db, context, write.caller.personId, applicationId, 'staff');
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer.issued',
    body.conditions.length > 0 ? 'conditional' : 'unconditional',
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.issue_offer(${applicationId}::uuid,
                 ${`{${body.conditions.join(',')}}`}::text[], ${body.responseDays}::integer,
                 ${authorizationId}::uuid)::text AS id`,
      ),
    context,
  );
}

/** The counsellor withdraws an issued offer with a reason code (owner decision 2026-12-21). */
export async function withdrawOffer(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  body: WithdrawOfferRequest,
): Promise<StaffOffersOutcome> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer.withdrawn',
    body.reasonCode,
    async (tx) => {
      await assertOfferOf(tx, applicationId, offerId);
      return selectId(
        tx,
        sql`SELECT admissions.withdraw_offer(${offerId}::uuid, ${body.reasonCode})::text AS id`,
      );
    },
  );
}

/** The counsellor finds one condition met or failed, with its method. */
export async function decideOfferCondition(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  conditionId: string,
  body: DecideOfferConditionRequest,
): Promise<StaffOffersOutcome> {
  const decided = await counsellorStep(
    db,
    write,
    applicationId,
    'admissions.offer_condition.decided',
    `${body.status}:${body.method}`,
    async (tx) => {
      await assertConditionOf(tx, applicationId, offerId, conditionId);
      return selectId(
        tx,
        sql`SELECT admissions.decide_offer_condition(${conditionId}::uuid, ${body.status},
                 ${body.method}, ${body.documentId}::uuid)::text AS id`,
      );
    },
  );
  // The last condition met of an accepted offer makes the student (task 28).
  if (body.status === 'met') {
    await enrollWhenReady(
      db,
      tenantContext(write.caller, write.tenantId),
      write.caller.personId,
      applicationId,
    );
  }
  return decided;
}

/** The offer belongs to the application in the path, as the caller's RLS shows it (404 otherwise). */
async function assertOfferOf(
  tx: ContextTransaction,
  applicationId: string,
  offerId: string,
): Promise<void> {
  const found = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM admissions.offers o
                        WHERE o.id = ${offerId}::uuid
                          AND o.application_id = ${applicationId}::uuid) AS found`,
  );
  if (found.rows[0]?.found !== true) throw new NotFoundException();
}

/** The condition belongs to the offer and application in the path, as the caller's RLS shows it (404 otherwise). */
async function assertConditionOf(
  tx: ContextTransaction,
  applicationId: string,
  offerId: string,
  conditionId: string,
): Promise<void> {
  const found = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM admissions.offer_conditions c
                         JOIN admissions.offers o ON o.id = c.offer_id
                        WHERE c.id = ${conditionId}::uuid AND o.id = ${offerId}::uuid
                          AND o.application_id = ${applicationId}::uuid) AS found`,
  );
  if (found.rows[0]?.found !== true) throw new NotFoundException();
}

// ---------------------------------------------------------------------------
// Applicant writes
// ---------------------------------------------------------------------------

async function applicantStep(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  action: string,
  reasonCode: string | undefined,
  step: (tx: ContextTransaction) => Promise<string>,
  now: OfferClock,
): Promise<ApplicantOffersOutcome> {
  const context = selfContext(write.caller);
  const outcome = await idempotentStep(
    db,
    context,
    {
      // The applicant has no tenant scope: keys and audit on HQ (2.19.5).
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      before: async (tx) => {
        await applicationFacts(tx, applicationId, { personId: write.caller.personId });
      },
    },
    step,
  );
  const view = await withTransactionContext(db, context, (tx) =>
    applicantViewIn(tx, write.caller, applicationId, now()),
  );
  return { outcome, view };
}

/**
 * The applicant accepts or declines their own issued offer (CMS-ADM-04).
 * An acceptance runs the gate again and keeps its authorization; a decline
 * is final (Decisions 50). The same key answers the first result again
 * (CMS-ADM-05: a retried acceptance changes nothing).
 */
export async function respondToOffer(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  offerId: string,
  body: RespondToOfferRequest,
  now: OfferClock = systemClock,
): Promise<ApplicantOffersOutcome> {
  const accept = body.response === 'accept';
  const context = selfContext(write.caller);
  const replay = await isReplay(
    db,
    context,
    HQ_TENANT_ID,
    write.caller.personId,
    write.idempotency,
  );
  let authorizationId: string | null = null;
  if (accept && !replay) {
    // Only for an offer of this application the applicant can see.
    await withTransactionContext(db, context, (tx) => assertOfferOf(tx, applicationId, offerId));
    authorizationId = await gateAuthorization(
      db,
      context,
      write.caller.personId,
      applicationId,
      'applicant',
    );
  }
  const answered = await applicantStep(
    db,
    write,
    applicationId,
    accept ? 'admissions.offer.accepted' : 'admissions.offer.declined',
    undefined,
    async (tx) => {
      await assertOfferOf(tx, applicationId, offerId);
      return selectId(
        tx,
        sql`SELECT admissions.respond_to_offer(${offerId}::uuid, ${accept},
                 ${authorizationId}::uuid)::text AS id`,
      );
    },
    now,
  );
  // The student record (task 28), also on a replay: a retried acceptance
  // finds the first one (CMS-ADM-05) or completes one a failure missed.
  if (accept) {
    await enrollWhenReady(db, context, write.caller.personId, applicationId);
  }
  return answered;
}

/** The applicant appeals a rejection once, within 30 days (CMS-ADM-04, Decisions 50). */
export async function fileAppeal(
  db: Database,
  write: ApplicantOfferWrite,
  applicationId: string,
  groundsCode: AppealGrounds,
  now: OfferClock = systemClock,
): Promise<ApplicantOffersOutcome> {
  return applicantStep(
    db,
    write,
    applicationId,
    'admissions.appeal.filed',
    groundsCode,
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.file_appeal(${applicationId}::uuid, ${groundsCode})::text AS id`,
      ),
    now,
  );
}

// ---------------------------------------------------------------------------
// HQ writes and the appeal queue
// ---------------------------------------------------------------------------

/**
 * An HQ admissions officer upholds or dismisses an appeal (Q-16, Decisions
 * 50); the database refuses anyone who took an earlier decision on the
 * application. An upheld appeal passes the gate first. An appeal of a
 * not_eligible rejection needs two different officers (owner decision
 * 2026-12-24): the first is recorded, the second completes it and its
 * authorization is kept on the eligibility chain.
 */
export async function decideAppeal(
  db: Database,
  write: HqOfferWrite,
  appealId: string,
  body: DecideAppealRequest,
): Promise<StaffOffersOutcome> {
  const context = hqContext(write.caller);
  const uphold = body.decision === 'uphold';
  const applicationId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ application_id: string }>(
      sql`SELECT p.application_id::text FROM admissions.decision_appeals p
           WHERE p.id = ${appealId}::uuid`,
    );
    return result.rows[0]?.application_id;
  });
  if (applicationId === undefined) throw new NotFoundException();
  const replay = await isReplay(
    db,
    context,
    HQ_TENANT_ID,
    write.caller.personId,
    write.idempotency,
  );
  const authorizationId =
    uphold && !replay
      ? await gateAuthorization(db, context, write.caller.personId, applicationId, 'staff')
      : null;
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action: uphold
        ? async (tx) => {
            // An eligibility appeal's first approval is recorded, not decided.
            const result = await tx.execute<{ status: string }>(
              sql`SELECT p.status FROM admissions.decision_appeals p
                   WHERE p.id = ${appealId}::uuid`,
            );
            return result.rows[0]?.status === 'first_upheld'
              ? 'admissions.appeal.first_upheld'
              : 'admissions.appeal.upheld';
          }
        : 'admissions.appeal.dismissed',
      reasonCode: body.reasonCode,
    },
    (tx) =>
      selectId(
        tx,
        sql`SELECT admissions.decide_appeal(${appealId}::uuid, ${uphold}, ${body.reasonCode},
                 ${authorizationId}::uuid)::text AS id`,
      ),
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'hq_officer', write.caller.personId, applicationId, null),
  );
  return { outcome, view };
}

/**
 * The open appeals, oldest first in keyset pages by the appeal id. Appeals
 * of the caller's own application are left out; one the caller may not
 * decide (an earlier decision of theirs) is listed, and its view leaves
 * `decide_appeal` out.
 */
export async function listDecisionAppeals(
  db: Database,
  caller: OfferStaffCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<DecisionAppealPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<{
      appeal_id: string;
      application_id: string;
      application_number: string;
      handling_tenant_id: string;
      rejection_reason_code: RejectionReason | 'conditions_not_met';
      grounds_code: AppealGrounds;
      filed_at: string | Date;
      first_upheld_by: string | null;
    }>(
      sql`SELECT p.id::text AS appeal_id, a.id::text AS application_id, a.application_number,
                 a.handling_tenant_id::text, d.reason_code AS rejection_reason_code,
                 p.grounds_code, p.filed_at, p.first_upheld_by::text
            FROM admissions.decision_appeals p
            JOIN admissions.applications a ON a.id = p.application_id
            JOIN admissions.application_decisions d ON d.id = p.decision_id
           WHERE p.status IN ('submitted', 'first_upheld')
             AND a.person_id <> ${caller.personId}::uuid
             ${query.afterId === undefined ? sql`` : sql`AND p.id > ${query.afterId}::uuid`}
           ORDER BY p.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        appealId: row.appeal_id,
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        rejectionReasonCode: row.rejection_reason_code,
        groundsCode: row.grounds_code,
        filedAt: iso(row.filed_at),
        firstUpheldBy: row.first_upheld_by,
      })),
      nextCursor:
        result.rows.length > query.limit && last !== undefined
          ? encodeIdCursor(last.appeal_id)
          : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Condition waivers (task 27b)
// ---------------------------------------------------------------------------

/**
 * The counsellor of the handling tenant asks HQ to waive one pending
 * condition, with a reason code (CMS-ADM-03 "route exceptions to authorized
 * officer"; Decisions 55). The counsellor never approves one.
 */
export async function requestConditionWaiver(
  db: Database,
  write: TenantOfferWrite,
  applicationId: string,
  offerId: string,
  conditionId: string,
  body: RequestConditionWaiverRequest,
): Promise<StaffOffersOutcome> {
  return counsellorStep(
    db,
    write,
    applicationId,
    'admissions.condition_waiver.requested',
    body.reasonCode,
    async (tx) => {
      await assertConditionOf(tx, applicationId, offerId, conditionId);
      return selectId(
        tx,
        sql`SELECT admissions.request_condition_waiver(${conditionId}::uuid,
                 ${body.reasonCode})::text AS id`,
      );
    },
    undefined,
    // The waiver names its offer and condition (27b row: audited with the
    // offer, the condition and the reason code).
    (waiverId) => ({ type: WAIVER_AUDIT_TARGET, id: waiverId }),
  );
}

/**
 * The audit target of every waiver step: the waiver (its request step's
 * id), which names the offer, the condition and the application.
 */
const WAIVER_AUDIT_TARGET = 'admissions.condition_waiver';

/** The audit action of a waiver step. */
const WAIVER_STEP_ACTIONS: Readonly<Record<WaiverStepFacts['step'], string>> = {
  requested: 'admissions.condition_waiver.requested',
  first_approval: 'admissions.condition_waiver.first_approved',
  approved: 'admissions.condition_waiver.approved',
  refused: 'admissions.condition_waiver.refused',
};

/**
 * An HQ admissions officer approves or refuses a condition waiver (owner
 * decision 2026-12-24, as for eligibility exceptions): the first approval is
 * recorded, a second, different officer completes it; never the requester or
 * the applicant (the database refuses them). An approval passes the gate
 * first and the completing step keeps its authorization (REG-02). Once the
 * waiver is approved the student record follows when the offer is accepted
 * and nothing else waits (task 28), also on a replay.
 */
export async function decideConditionWaiver(
  db: Database,
  write: HqOfferWrite,
  waiverId: string,
  body: DecideConditionWaiverRequest,
): Promise<StaffOffersOutcome> {
  const context = hqContext(write.caller);
  const approve = body.decision === 'approve';
  const applicationId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ application_id: string }>(
      sql`SELECT d.application_id::text FROM admissions.condition_waiver_decisions d
           WHERE d.id = ${waiverId}::uuid AND d.step = 'requested'`,
    );
    return result.rows[0]?.application_id;
  });
  if (applicationId === undefined) throw new NotFoundException();
  const replay = await isReplay(
    db,
    context,
    HQ_TENANT_ID,
    write.caller.personId,
    write.idempotency,
  );
  const authorizationId =
    approve && !replay
      ? await gateAuthorization(db, context, write.caller.personId, applicationId, 'staff')
      : null;
  let stepId: string | undefined;
  const outcome = await idempotentStep(
    db,
    context,
    {
      keyTenantId: HQ_TENANT_ID,
      personId: write.caller.personId,
      idempotency: write.idempotency,
      auditTenantId: HQ_TENANT_ID,
      applicationId,
      action: async (tx) => {
        const result = await tx.execute<{ step: WaiverStepFacts['step'] }>(
          sql`SELECT d.step FROM admissions.condition_waiver_decisions d
               WHERE d.id = ${stepId ?? null}::uuid`,
        );
        const step = result.rows[0]?.step;
        if (step === undefined) throw new Error('admissions.step_result_invalid');
        return WAIVER_STEP_ACTIONS[step];
      },
      reasonCode: body.reasonCode,
      auditTarget: () => ({ type: WAIVER_AUDIT_TARGET, id: waiverId }),
    },
    async (tx) => {
      stepId = await selectId(
        tx,
        sql`SELECT admissions.decide_condition_waiver(${waiverId}::uuid, ${approve},
                 ${body.reasonCode}, ${authorizationId}::uuid)::text AS id`,
      );
      return stepId;
    },
  );
  const view = await withTransactionContext(db, context, (tx) =>
    staffViewIn(tx, 'hq_officer', write.caller.personId, applicationId, null),
  );
  if (
    view.conditionWaivers.some((waiver) => waiver.id === waiverId && waiver.status === 'approved')
  ) {
    await enrollWhenReady(db, context, write.caller.personId, applicationId);
  }
  return { outcome, view };
}

/**
 * The open condition waivers, oldest first in keyset pages by the waiver
 * id: requested or first approved, with the condition still pending and the
 * offer live. Waivers on the caller's own application are left out; one the
 * caller may not decide (their own request or first approval) is listed,
 * and its case view leaves `decide_condition_waiver` out.
 */
export async function listConditionWaivers(
  db: Database,
  caller: OfferStaffCaller,
  query: { readonly limit: number; readonly afterId?: string },
): Promise<ConditionWaiverPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<{
      waiver_id: string;
      application_id: string;
      application_number: string;
      handling_tenant_id: string;
      offer_id: string;
      condition_id: string;
      condition_code: OfferConditionCode;
      reason_code: ConditionWaiverRequestReason;
      requested_at: string | Date;
      requested_by: string;
      first_approved_by: string | null;
    }>(
      sql`SELECT r.id::text AS waiver_id, a.id::text AS application_id, a.application_number,
                 a.handling_tenant_id::text, o.id::text AS offer_id,
                 c.id::text AS condition_id, c.code AS condition_code, r.reason_code,
                 r.created_at AS requested_at, r.decided_by::text AS requested_by,
                 f.decided_by::text AS first_approved_by
            FROM admissions.condition_waiver_decisions r
            JOIN admissions.offer_conditions c ON c.id = r.condition_id
            JOIN admissions.offers o ON o.id = c.offer_id
            JOIN admissions.applications a ON a.id = r.application_id
            LEFT JOIN admissions.condition_waiver_decisions f
                   ON f.condition_id = r.condition_id AND f.step = 'first_approval'
           WHERE r.step = 'requested'
             AND NOT EXISTS (SELECT 1 FROM admissions.condition_waiver_decisions e
                              WHERE e.condition_id = r.condition_id
                                AND e.step IN ('approved', 'refused'))
             AND c.status = 'pending'
             AND (o.status = 'accepted' OR (o.status = 'issued' AND o.expires_at > now()))
             AND a.status <> 'withdrawn'
             AND a.person_id <> ${caller.personId}::uuid
             ${query.afterId === undefined ? sql`` : sql`AND r.id > ${query.afterId}::uuid`}
           ORDER BY r.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        waiverId: row.waiver_id,
        applicationId: row.application_id,
        applicationNumber: row.application_number,
        handlingTenantId: row.handling_tenant_id,
        offerId: row.offer_id,
        conditionId: row.condition_id,
        conditionCode: row.condition_code,
        requestReasonCode: row.reason_code,
        requestedAt: iso(row.requested_at),
        requestedBy: row.requested_by,
        firstApprovedBy: row.first_approved_by,
      })),
      nextCursor:
        result.rows.length > query.limit && last !== undefined
          ? encodeIdCursor(last.waiver_id)
          : null,
    };
  });
}

// ---------------------------------------------------------------------------
// The worker's expiry
// ---------------------------------------------------------------------------

/** Offers expired per call; the task repeats until a call expires fewer. */
export const OFFER_EXPIRY_BATCH = 100;

/** At most this many batches per run, so one run stays short. */
const MAX_EXPIRY_BATCHES = 20;

/**
 * Expires issued offers past their response window (admissions.expire_offers()),
 * one batch per transaction, each expiry audited as a system event on the
 * HQ stream in the same transaction; their notices are queued by the
 * definer. Returns how many expired.
 */
export async function expireOffers(db: Database, batchSize = OFFER_EXPIRY_BATCH): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_EXPIRY_BATCHES; batch += 1) {
    const expired = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ offer_id: string; application_id: string }>(
        sql`SELECT e.offer_id::text, e.application_id::text
              FROM admissions.expire_offers(${batchSize}::integer) e`,
      );
      for (const row of result.rows) {
        await auditOffer(tx, {
          tenantId: HQ_TENANT_ID,
          actor: { type: 'system' },
          action: 'admissions.offer.expired',
          applicationId: row.application_id,
        });
      }
      return result.rows.length;
    });
    total += expired;
    if (expired < batchSize) break;
  }
  return total;
}
