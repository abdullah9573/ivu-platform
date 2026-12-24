import type { ApplicantOffersView, StaffOffersView } from '@ivu/contracts';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import { readOfferBlockers } from '../../eligibility/application/eligibility-views.js';
import { iso, isoOrNull } from '../../shared/application/admissions-common.js';
import {
  allowedApplicantActions,
  allowedStaffActions,
  appealOpenUntil,
  type OfferStaffViewer,
} from '../domain/offer-rules.js';
import { conditionViewStatus } from '../domain/waiver-rules.js';
import {
  appealFacts,
  conditionWaivers,
  decisionFacts,
  offerFacts,
  waivableConditions,
} from './offer-case-facts.js';
import {
  hqContext,
  selfContext,
  systemClock,
  tenantContext,
  type OfferApplicantCaller,
  type OfferClock,
  type OfferStaffCaller,
} from './offer-access.js';
import { applicationFacts, caseRows, tookEarlierDecision, type CaseRows } from './offer-rows.js';

// The offers views of one application: the staff view (counsellor or HQ
// officer) and the applicant's own (Milestone 1 tasks 27 and 27b).

function staffDecisions(rows: CaseRows): StaffOffersView['decisions'] {
  return rows.decisions.map((row) => ({
    id: row.id,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    reasonCode: row.reason_code,
    createdAt: iso(row.created_at),
    decidedBy: row.decided_by,
    actingTenantId: row.acting_tenant_id,
  }));
}

function staffOffers(rows: CaseRows): StaffOffersView['offers'] {
  return rows.offers.map((offer) => ({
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
  }));
}

function staffAppeals(rows: CaseRows): StaffOffersView['appeals'] {
  return rows.appeals.map((appeal) => ({
    id: appeal.id,
    decisionId: appeal.decision_id,
    groundsCode: appeal.grounds_code,
    status: appeal.status,
    filedAt: iso(appeal.filed_at),
    decidedAt: isoOrNull(appeal.decided_at),
    outcomeReasonCode: appeal.outcome_reason_code,
    firstUpheldBy: appeal.first_upheld_by,
    decidedBy: appeal.decided_by,
  }));
}

/** The staff view of one application, inside the caller's transaction. */
export async function staffViewIn(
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
    decisions: staffDecisions(rows),
    offers: staffOffers(rows),
    appeals: staffAppeals(rows),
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

function applicantOffers(rows: CaseRows): ApplicantOffersView['offers'] {
  return rows.offers.map((offer) => ({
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
  }));
}

function applicantAppeals(rows: CaseRows): ApplicantOffersView['appeals'] {
  return rows.appeals.map((appeal) => ({
    id: appeal.id,
    decisionId: appeal.decision_id,
    groundsCode: appeal.grounds_code,
    // A first approval is not a decision yet (owner decision 2026-12-24).
    status: appeal.status === 'first_upheld' ? 'submitted' : appeal.status,
    filedAt: iso(appeal.filed_at),
    decidedAt: isoOrNull(appeal.decided_at),
    outcomeReasonCode: appeal.outcome_reason_code,
  }));
}

/** The applicant's view of their own application, inside their transaction. */
export async function applicantViewIn(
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
    offers: applicantOffers(rows),
    appeals: applicantAppeals(rows),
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
