import { Logger, NotFoundException } from '@nestjs/common';
import type { ApplicantOffersView, StaffOffersView } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';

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
//
// This file holds the callers, their transaction contexts and the audit
// event; each group of use cases has its own file next to it.

/** The logger of the offer paths: codes only, never personal data. */
export const offersLogger = new Logger('Admissions');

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

/** The real clock, the default of every use case that takes one. */
export const systemClock: OfferClock = () => new Date();

/** The counsellor's transaction: the path's tenant only (TEN-01). */
export function tenantContext(caller: OfferStaffCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The HQ officer's transaction: the caller's whole scope, so an HQ role that
 * inherits down reads every franchise's applications (as eligibility does);
 * the definers check that HQ itself is in it.
 */
export function hqContext(caller: OfferStaffCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** The applicant's transaction: no tenant scope, their own rows only (self policies). */
export function selfContext(caller: OfferApplicantCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/** The worker's transaction for applicant notices and expiries (HQ owns the record). */
export const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** An audit target of an offer step. */
export interface AuditTarget {
  readonly type: string;
  readonly id: string;
}

/** Writes one audit event of an offer step, IDs and codes only (SEC-07). */
export async function auditOffer(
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
