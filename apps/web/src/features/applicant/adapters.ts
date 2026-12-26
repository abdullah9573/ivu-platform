/**
 * Maps the API's applicant answers (`@ivu/contracts`: the application, the applicant's offers view
 * and the public catalog entry it was started from) onto the views the applicant pages use
 * (`./contracts`). Only the server's values are passed on; codes become plain words here (copy, not
 * rules), and what the applicant may do comes from the answers' `allowedActions` only.
 */
import type {
  Application as ApiApplication,
  ApplicantOffersView,
  PublicCatalogEntryDetail,
} from '@ivu/contracts';
import type * as ap from './contracts';

type ApiOffer = ApplicantOffersView['offers'][number];

/** Decision reasons in words for the applicant (CMS-ADM-04: every decision has its reason). */
const DECISION_REASON: Record<string, string> = {
  cohort_full: 'The intake is full.',
  awaiting_capacity: 'We are waiting to see if more places open.',
  late_application: 'The application arrived after most places were taken.',
  not_eligible: 'The application does not meet the entry requirements.',
  identity_not_confirmed: 'We could not confirm your identity.',
  incomplete_evidence: 'The evidence we asked for was not complete.',
  offer_not_taken_up: 'The offer was not taken up in time.',
  conditions_not_met: 'The conditions of the offer were not met.',
};

/** Appeal outcomes in words for the applicant. */
const APPEAL_REASON: Record<string, string> = {
  decision_error_found: 'We found an error in the decision.',
  new_evidence_accepted: 'We accepted your new evidence.',
  procedure_not_followed: 'The procedure was not followed.',
  decision_stands: 'The decision stands.',
  grounds_not_shown: 'The grounds of the appeal were not shown.',
};

/** Offer conditions in words for the applicant. */
const CONDITION: Record<string, string> = {
  final_transcript: 'Send your final transcript.',
  english_test_result: 'Send your English test result.',
  qualification_completion: 'Show that you completed your qualification.',
  original_documents: 'Show your original documents.',
  deposit: 'Pay the deposit.',
};

const KIND_LABEL: Record<ap.DocumentKind, string> = {
  id: 'Identity document',
  transcript: 'Transcript',
  english_test: 'English test result',
  other: 'Other document',
};

/** The programme's name and intake, from the public catalog entry (null once it is withdrawn). */
function programmeOf(entry: PublicCatalogEntryDetail | null) {
  return {
    programmeTitle: entry?.title ?? 'Your programme',
    intakeLabel: entry?.intake.sessionName ?? '',
  };
}

/** A document as the pages show it: the API keeps no file name, so its kind names it. */
function documentOf(d: ApiApplication['documents'][number]): ap.ApplicationDocument {
  const status: ap.FileStatus = d.fileStatus === 'unknown' ? 'uploaded' : d.fileStatus;
  return {
    id: d.id,
    kind: d.kind,
    fileName: KIND_LABEL[d.kind],
    status,
    // A file is `available` only after the server's malware scan passed (task 6).
    scanStatus: status === 'available' ? 'clean' : status === 'rejected' ? 'error' : 'pending',
    rejectionReason: null,
  };
}

/**
 * The reason of the refusal or waitlisting the application is in now (CMS-ADM-04): only the latest
 * decision counts, and only while the application still has the status it set; a later decision
 * (taken off the waiting list, an appeal upheld) replaces it.
 */
function decisionOf(
  view: ApplicantOffersView | null,
  status: ApiApplication['status'],
): ap.DecisionReason | null {
  const last = view?.decisions.at(-1);
  if (!last || (last.toStatus !== 'rejected' && last.toStatus !== 'waitlisted')) return null;
  if (last.toStatus !== status) return null;
  return {
    reasonCode: last.reasonCode,
    reason: DECISION_REASON[last.reasonCode] ?? 'Contact admissions to hear the reason.',
  };
}

/** The latest appeal of a refusal, with its outcome in words. */
function appealOf(view: ApplicantOffersView | null): ap.DecisionAppeal | null {
  const last = view?.appeals.at(-1);
  if (!last) return null;
  return {
    id: last.id,
    status: last.status === 'dismissed' ? 'rejected' : last.status,
    submittedAt: last.filedAt,
    outcomeReason: last.outcomeReasonCode ? (APPEAL_REASON[last.outcomeReasonCode] ?? null) : null,
  };
}

/** What the applicant may do now: the application's actions and the offers view's. */
function actionsOf(app: ApiApplication, view: ApplicantOffersView | null): ap.ApplicationAction[] {
  const actions: ap.ApplicationAction[] = [];
  if (app.allowedActions.includes('edit')) actions.push('edit');
  if (app.allowedActions.includes('submit')) actions.push('submit');
  const offerActions = view?.allowedActions ?? [];
  if (offerActions.includes('accept_offer') || offerActions.includes('decline_offer'))
    actions.push('reply_to_offer');
  if (offerActions.includes('appeal')) actions.push('appeal');
  return actions;
}

/** One application as the pages show it. */
export function applicationOf(
  app: ApiApplication,
  entry: PublicCatalogEntryDetail | null,
  view: ApplicantOffersView | null,
): ap.Application {
  return {
    id: app.id,
    applicationNumber: app.applicationNumber,
    catalogEntryId: app.catalogEntryId,
    programmeId: app.programVersionId,
    ...programmeOf(entry),
    intakeId: app.intakeId,
    status: app.status,
    // An answer not given yet (null on the server) is an empty field on the form.
    formAnswers: {
      countryOfResidence: app.formAnswers?.countryOfResidence ?? '',
      birthDate: app.formAnswers?.birthDate ?? '',
      highestQualification: app.formAnswers?.highestQualification ?? '',
      alternativeVerification: app.formAnswers?.alternativeVerification ?? null,
    },
    documents: app.documents.map(documentOf),
    consent:
      app.privacyNoticeVersionId && app.privacyNoticeAcceptedAt
        ? { noticeVersionId: app.privacyNoticeVersionId, givenAt: app.privacyNoticeAcceptedAt }
        : null,
    rowVersion: app.rowVersion,
    submittedAt: app.submittedAt,
    history: app.history
      .filter((e) => e.kind === 'status')
      .map((e) => ({ status: e.status, at: e.at })),
    decision: decisionOf(view, app.status),
    appeal: appealOf(view),
    allowedActions: actionsOf(app, view),
  };
}

/** The offer to show: the open one, otherwise the latest. */
function currentOffer(offers: readonly ApiOffer[]): ApiOffer | undefined {
  return offers.find((o) => o.status === 'issued') ?? offers.at(-1);
}

/** The applicant's offer on an application, or null when none was made. */
export function offerOf(
  view: ApplicantOffersView,
  entry: PublicCatalogEntryDetail | null,
): ap.Offer | null {
  const offer = currentOffer(view.offers);
  if (!offer) return null;
  const allowed: ('accept' | 'decline')[] = [];
  if (view.allowedActions.includes('accept_offer')) allowed.push('accept');
  if (view.allowedActions.includes('decline_offer')) allowed.push('decline');
  return {
    id: offer.id,
    applicationId: view.applicationId,
    applicationNumber: view.applicationNumber,
    ...programmeOf(entry),
    kind: offer.kind,
    status: offer.status,
    expiresAt: offer.expiresAt,
    conditions: offer.conditions.map((c) => ({
      code: c.code,
      description: CONDITION[c.code] ?? 'A condition set by admissions.',
      status: c.status,
    })),
    allowedActions: offer.status === 'issued' ? allowed : [],
  };
}
