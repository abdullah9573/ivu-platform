import { createHash } from 'node:crypto';

// Email template content (data model 2.15; decision log 2026-12-20,
// Milestone 1 task 7). The content is reviewed code; each version's row in
// notifications.template_versions pins the SHA-256 of exactly this content,
// so changing a text means a new version (a new entry here and a migration
// row), never an edit of a published one. Templates hold no personal data:
// values are filled in at send time and never stored.
//
// Plain text only: no HTML, so a value can never inject markup or a link.
// Non-English versions belong in locales/ (AGENTS.md section 2) once the
// first one is needed.

/** One template version's content. */
export interface EmailTemplateContent {
  readonly code: string;
  readonly versionNo: number;
  readonly locale: string;
  readonly subject: string;
  readonly text: string;
  /** Every `{{name}}` in the subject and text, each required at send time. */
  readonly variables: readonly string[];
}

/** The key of a template version in the registry. */
export function templateKey(code: string, versionNo: number, locale: string): string {
  return `${code}@${versionNo}:${locale}`;
}

/**
 * The SHA-256 of a version's content as the database pins it: the UTF-8
 * bytes of the canonical JSON `{"subject":...,"text":...}`.
 */
export function templateContentHash(
  content: Pick<EmailTemplateContent, 'subject' | 'text'>,
): Buffer {
  return createHash('sha256')
    .update(JSON.stringify({ subject: content.subject, text: content.text }), 'utf8')
    .digest();
}

/** Every template version in code, keyed by templateKey(). */
export const EMAIL_TEMPLATES: Readonly<Record<string, EmailTemplateContent>> = {
  // A role was added to the person's account (account security notice;
  // migration 20261220004100, template id 8356ef40-...).
  [templateKey('identity.role_granted', 1, 'en')]: {
    code: 'identity.role_granted',
    versionNo: 1,
    locale: 'en',
    subject: 'A role was added to your IVU account',
    text:
      'Hello,\n\n' +
      'The role "{{roleName}}" was added to your IVU account.\n\n' +
      'If you did not expect this, contact your administrator at once.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['roleName'],
  },
  // An HQ privileged holder's removal was asked for: every security auditor
  // is told (Milestone 1 task 4; migration 20261221040100, template id
  // 81c4cf3d-...). IDs only: never who is removed or who asked.
  [templateKey('identity.privileged_removal_requested', 1, 'en')]: {
    code: 'identity.privileged_removal_requested',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU security notice: removal of an HQ privileged role requested',
    text:
      'Hello,\n\n' +
      'You receive this because you hold the security auditor role at IVU HQ.\n\n' +
      'An HQ staff administrator asked to remove the privileged roles of an HQ staff member ' +
      '(request {{requestId}}). The person was signed out at once. The removal needs the ' +
      'approval of a privacy officer or a security auditor within 24 hours, or it expires.\n\n' +
      'Removal requests naming this person in the last 7 days, this one included: ' +
      '{{recentRequests}}. More than 1 may mean someone is trying to lock people out.\n\n' +
      'Suspected takeover of a privacy officer or security auditor: {{namesApprover}}. If yes, ' +
      "the person's roles are suspended only after a second approver confirms it.\n\n" +
      'Review the request in the IVU staff portal. If you did not expect it, contact the ' +
      'other security auditors at once.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['requestId', 'recentRequests', 'namesApprover'],
  },
  // A break-glass grant ended: every security auditor who may review it is
  // told (Milestone 1 task 57, TEN-05; migration 20261223170100). IDs only:
  // never who held the access or who approved it.
  [templateKey('identity.break_glass_review_due', 1, 'en')]: {
    code: 'identity.break_glass_review_due',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU security notice: emergency access ended and needs your review',
    text:
      'Hello,\n\n' +
      'You receive this because you hold the security auditor role at IVU HQ.\n\n' +
      'An emergency (break-glass) access grant has ended (review {{reviewId}}). It needs an ' +
      'independent review: check that the access was used only for its stated purpose and ' +
      'record the outcome in the IVU staff portal.\n\n' +
      'You are told because you neither held, requested nor approved this access. ' +
      'Nobody who did may record the review.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['reviewId'],
  },
  // A bulk export was requested (Milestone 1 task 57, threat model Q-6;
  // migration 20261223170100). IDs and counts only: never who asked or the data.
  [templateKey('identity.bulk_export_requested', 1, 'en')]: {
    code: 'identity.bulk_export_requested',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU security notice: bulk data export requested',
    text:
      'Hello,\n\n' +
      'You receive this because you hold the security auditor role at IVU HQ.\n\n' +
      'A bulk data export was requested (export {{exportId}}): data of {{subjectCount}} ' +
      'people across {{tenantCount}} tenants. It needs the approval of a privacy officer or ' +
      'a security auditor other than the requester within 72 hours, or it expires.\n\n' +
      'Review the export in the IVU staff portal. If you did not expect it, contact the ' +
      'other security auditors at once.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['exportId', 'subjectCount', 'tenantCount'],
  },
  // A safeguarding case was routed to an officer (Milestone 1 task 45, OPS-09;
  // migration 20261224300600). "New case, sign in" with the case id only:
  // never who reported, who it is about or what happened.
  [templateKey('services.safeguarding_case_assigned', 1, 'en')]: {
    code: 'services.safeguarding_case_assigned',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU safeguarding: a new case is waiting for you',
    text:
      'Hello,\n\n' +
      'You receive this because you are an IVU safeguarding officer.\n\n' +
      'A safeguarding case has been assigned to you (case {{caseId}}). Sign in to the IVU ' +
      'staff portal to read it. This message holds no details of the case.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['caseId'],
  },
  // Admissions decisions and offers to the applicant (Milestone 1 task 27,
  // CMS-ADM-04; migration 20261224200500): one message per transition, the
  // application number only; the reasons stay behind the sign-in.
  [templateKey('admissions.offer_issued', 1, 'en')]: {
    code: 'admissions.offer_issued',
    versionNo: 1,
    locale: 'en',
    subject: 'You have an offer from IVU',
    text:
      'Hello,\n\n' +
      'You have an offer of a place for application {{applicationNumber}}. ' +
      'Please accept or decline it before it expires.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.offer_accepted', 1, 'en')]: {
    code: 'admissions.offer_accepted',
    versionNo: 1,
    locale: 'en',
    subject: 'You accepted your IVU offer',
    text:
      'Hello,\n\n' +
      'You accepted the offer for application {{applicationNumber}}. ' +
      'We will tell you about the next steps.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.offer_declined', 1, 'en')]: {
    code: 'admissions.offer_declined',
    versionNo: 1,
    locale: 'en',
    subject: 'You declined your IVU offer',
    text:
      'Hello,\n\n' +
      'You declined the offer for application {{applicationNumber}}. This application is now ' +
      'closed. You may apply again for a later intake.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.offer_expired', 1, 'en')]: {
    code: 'admissions.offer_expired',
    versionNo: 1,
    locale: 'en',
    subject: 'Your IVU offer has expired',
    text:
      'Hello,\n\n' +
      'The offer for application {{applicationNumber}} expired before it was answered.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.offer_withdrawn', 1, 'en')]: {
    code: 'admissions.offer_withdrawn',
    versionNo: 1,
    locale: 'en',
    subject: 'Your IVU offer was withdrawn',
    text:
      'Hello,\n\n' +
      'The offer for application {{applicationNumber}} was withdrawn. The reason is shown ' +
      'when you sign in.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.condition_decided', 1, 'en')]: {
    code: 'admissions.condition_decided',
    versionNo: 1,
    locale: 'en',
    subject: 'A condition of your IVU offer was reviewed',
    text:
      'Hello,\n\n' +
      'A condition of the offer for application {{applicationNumber}} was reviewed. The result ' +
      'is shown when you sign in.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.application_under_review', 1, 'en')]: {
    code: 'admissions.application_under_review',
    versionNo: 1,
    locale: 'en',
    subject: 'Your IVU application is under review',
    text:
      'Hello,\n\n' +
      'Application {{applicationNumber}} is under review. We will tell you when a decision is ' +
      'made.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.application_waitlisted', 1, 'en')]: {
    code: 'admissions.application_waitlisted',
    versionNo: 1,
    locale: 'en',
    subject: 'Your IVU application is on the waiting list',
    text:
      'Hello,\n\n' +
      'Application {{applicationNumber}} is on the waiting list. We will tell you when a ' +
      'decision is made.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.application_rejected', 1, 'en')]: {
    code: 'admissions.application_rejected',
    versionNo: 1,
    locale: 'en',
    subject: 'A decision on your IVU application',
    text:
      'Hello,\n\n' +
      'A decision was made on application {{applicationNumber}}: we cannot offer you a place. ' +
      'The reason is shown when you sign in. You may appeal within 30 days.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.appeal_received', 1, 'en')]: {
    code: 'admissions.appeal_received',
    versionNo: 1,
    locale: 'en',
    subject: 'We received your IVU appeal',
    text:
      'Hello,\n\n' +
      'We received your appeal for application {{applicationNumber}}. A member of the IVU ' +
      'admissions team who took no part in the decision will review it.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.appeal_upheld', 1, 'en')]: {
    code: 'admissions.appeal_upheld',
    versionNo: 1,
    locale: 'en',
    subject: 'Your IVU appeal was upheld',
    text:
      'Hello,\n\n' +
      'Your appeal for application {{applicationNumber}} was upheld. Your application is under ' +
      'review again.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('admissions.appeal_dismissed', 1, 'en')]: {
    code: 'admissions.appeal_dismissed',
    versionNo: 1,
    locale: 'en',
    subject: 'A decision on your IVU appeal',
    text:
      'Hello,\n\n' +
      'Your appeal for application {{applicationNumber}} was not upheld. The reason is shown ' +
      'when you sign in.\n\n' +
      'Sign in to IVU to see the details.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  // An accepted applicant could not be enrolled yet (Milestone 1 task 28;
  // owner decision 2026-12-24; migration 20261225000600): to the handling
  // franchise's counsellors and to HQ admissions officers. The application
  // number only, never why (a duplicate-person review is HQ's knowledge,
  // task 25; a gate refusal is in the audit log).
  [templateKey('sis.enrollment_on_hold_franchise', 1, 'en')]: {
    code: 'sis.enrollment_on_hold_franchise',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU: an accepted applicant is not enrolled yet',
    text:
      'Hello,\n\n' +
      'The applicant of application {{applicationNumber}} accepted their offer, but IVU could ' +
      'not enrol them yet. HQ admissions has been told.\n\n' +
      'Sign in to the IVU staff portal to see the application.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  [templateKey('sis.enrollment_on_hold_hq', 1, 'en')]: {
    code: 'sis.enrollment_on_hold_hq',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU: an accepted applicant is not enrolled yet',
    text:
      'Hello,\n\n' +
      'The applicant of application {{applicationNumber}} accepted their offer, but IVU could ' +
      'not enrol them yet.\n\n' +
      'Sign in to the IVU staff portal to see what is needed.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber'],
  },
  // Franchise renewal messages (Milestone 1 task 50, FMS-10; migration
  // 20261228900400): the agreement version or remediation item id and a day
  // count only, never the remediation text, the people or the money.
  [templateKey('franchise.renewal_reminder', 1, 'en')]: {
    code: 'franchise.renewal_reminder',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU franchise agreement: renewal due',
    text:
      'Hello,\n\n' +
      'You receive this because you are an owner of an IVU franchise or an IVU HQ renewal ' +
      'manager.\n\n' +
      'A franchise agreement (version {{versionId}}) expires in {{daysLeft}} days. A renewal ' +
      'needs any open remediation put right and a fresh check of the teach-out funding. IVU HQ ' +
      'follows the renewal in the staff portal and contacts the franchise owners about it.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['versionId', 'daysLeft'],
  },
  [templateKey('franchise.agreement_lapsed', 1, 'en')]: {
    code: 'franchise.agreement_lapsed',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU franchise agreement expired without renewal',
    text:
      'Hello,\n\n' +
      'You receive this because you are an IVU HQ renewal manager.\n\n' +
      'A franchise agreement (version {{versionId}}) has expired without a renewal. New ' +
      'recruitment and enrolment under it are refused; every student keeps their access and ' +
      'records. Sign in to the IVU staff portal to record the franchise expiry with a second ' +
      'HQ person, or its exit.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['versionId'],
  },
  [templateKey('franchise.remediation_overdue', 1, 'en')]: {
    code: 'franchise.remediation_overdue',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU franchise renewal: a remediation item is overdue',
    text:
      'Hello,\n\n' +
      'You receive this because you are an IVU HQ renewal manager or the owner of the item.\n\n' +
      'A remediation item of a franchise renewal (item {{itemId}}) is past its due date. Sign ' +
      'in to the IVU staff portal to follow it up. This message holds no details of the item.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['itemId'],
  },
  // A student's transfer between franchises is complete (Milestone 1 task
  // 30, OPS-06; migration 20261231750400): no franchise, course or grade.
  [templateKey('sis.transfer_completed', 1, 'en')]: {
    code: 'sis.transfer_completed',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU: your transfer is complete',
    text:
      'Hello,\n\n' +
      'Your transfer to another IVU study centre is complete. Your completed courses, grades ' +
      'and access stay as they were.\n\n' +
      'Sign in to the IVU student portal to see your record and your new study centre.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: [],
  },
  // A held accepted applicant's intake closes soon (Milestone 1 task 28c,
  // owner decision 2026-12-24; migration 20261231700400): the application
  // number and the days left only, never why it is held.
  [templateKey('sis.enrollment_window_closing_hq', 1, 'en')]: {
    code: 'sis.enrollment_window_closing_hq',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU: an accepted applicant may miss their intake',
    text:
      'Hello,\n\n' +
      'The applicant of application {{applicationNumber}} accepted their offer but is not ' +
      'enrolled yet, and the intake closes in {{daysLeft}} days.\n\n' +
      'Sign in to the IVU staff portal to see what is needed before the intake closes.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: ['applicationNumber', 'daysLeft'],
  },
  // A refund succeeded (Milestone 2 task 6; CMS-FIN-03; decision log
  // 2026-12-24, task 54): no amount, method or reason (D12).
  [templateKey('finance.refund_succeeded', 1, 'en')]: {
    code: 'finance.refund_succeeded',
    versionNo: 1,
    locale: 'en',
    subject: 'IVU: your refund is complete',
    text:
      'Hello,\n\n' +
      'A refund to the payment method you paid with is complete. It may take a few days to show ' +
      'with your bank or card provider.\n\n' +
      'Sign in to the IVU student portal to see your invoices and payments.\n\n' +
      'This message was sent by IVU. Replies to this address are not read.\n',
    variables: [],
  },
};
