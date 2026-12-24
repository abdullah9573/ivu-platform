import { createHash } from 'node:crypto';
import { templateKey } from './email-templates.js';

// In-app template content (Milestone 1 task 59; CMS-AWARD-05; data model
// 2.15; decision log 2026-12-22). Like the email text, the content is
// reviewed code: each version's row in notifications.in_app_template_versions
// pins the SHA-256 of exactly this content, so a changed text is a new
// version (a new entry here and a migration row).
//
// A notice stores its template version and the values below, never a
// rendered text; the API renders it when the person reads it. Values are
// typed, and only these kinds exist, so a notice can hold no personal data
// and no sensitive content: an id, a count, a yes/no flag or the name of a
// reference-data entry (a role name). A notice about a sensitive matter
// (a safeguarding case, a grade before its release) says only that
// something new is waiting and names its id; the page behind it shows the
// details under its own permission. There is deliberately no free-text kind.
//
// Plain text only, never HTML, so a value can never inject markup or a link.

/** The kinds of value a notice may hold. */
export type InAppVariableKind = 'id' | 'count' | 'flag' | 'catalog_name';

/** One in-app template version's content. */
export interface InAppTemplateContent {
  readonly code: string;
  readonly versionNo: number;
  readonly locale: string;
  readonly title: string;
  readonly text: string;
  /** Every `{{name}}` in the title and text with the kind of its value. */
  readonly variables: Readonly<Record<string, InAppVariableKind>>;
}

/** Thrown when values do not fit a template; the job never retries it. */
export class InAppTemplateError extends Error {
  override readonly name = 'InAppTemplateError';
}

const PLACEHOLDER = /\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g;

/**
 * The exact form of each kind. A catalog name has the length of a role name
 * (core.roles.name, 200), no control or format character and no `@`, so it
 * can never carry an address; a value refused here skips only the notice,
 * never the email (email-delivery-job.ts).
 */
const KIND_PATTERNS: Readonly<Record<InAppVariableKind, RegExp>> = {
  id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  count: /^[0-9]{1,6}$/,
  flag: /^(?:yes|no)$/,
  catalog_name: /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}@]{1,200}$/u,
};

/**
 * The SHA-256 of a version's content as the database pins it: the UTF-8
 * bytes of the canonical JSON `{"title":...,"text":...}`.
 */
export function inAppContentHash(content: Pick<InAppTemplateContent, 'title' | 'text'>): Buffer {
  return createHash('sha256')
    .update(JSON.stringify({ title: content.title, text: content.text }), 'utf8')
    .digest();
}

/**
 * The values a notice stores: exactly the template's declared variables,
 * each checked against its kind. Values the email needs at send time only
 * (for example a one-time token) are dropped, never stored.
 */
export function pickInAppVariables(
  template: InAppTemplateContent,
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [name, kind] of Object.entries(template.variables)) {
    const value = values[name];
    if (value === undefined) throw new InAppTemplateError('notifications.in_app_value_missing');
    if (!KIND_PATTERNS[kind].test(value)) {
      throw new InAppTemplateError('notifications.in_app_value_invalid');
    }
    picked[name] = value;
  }
  return picked;
}

/** A rendered notice. */
export interface RenderedNotice {
  readonly title: string;
  readonly text: string;
}

/** Fills a template version with a notice's stored values, checking them again. */
export function renderInApp(
  template: InAppTemplateContent,
  stored: Readonly<Record<string, unknown>>,
): RenderedNotice {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(stored)) {
    if (typeof value === 'string') values[name] = value;
  }
  const checked = pickInAppVariables(template, values);
  const fill = (text: string): string =>
    text.replace(PLACEHOLDER, (_, name: string) => checked[name] ?? '');
  return { title: fill(template.title), text: fill(template.text) };
}

/**
 * Who may still read a message type's notices (owner decision 2026-12-22,
 * least privilege): a notice whose type names a role is shown only while
 * the person holds a current grant of that role on the notice's tenant, for
 * example removal alerts only to current HQ security auditors. A hidden
 * notice is kept (retention, data model 2.15), never deleted, and shows
 * again if the role is granted again. Types not listed here are about the
 * person themself and always shown.
 */
export const IN_APP_AUDIENCES: Readonly<Record<string, { readonly role: string }>> = {
  'identity.privileged_removal_requested': { role: 'security_auditor' },
  // Milestone 1 task 57: break-glass reviews and bulk exports (TEN-05, Q-6).
  'identity.break_glass_review_due': { role: 'security_auditor' },
  'identity.bulk_export_requested': { role: 'security_auditor' },
  // Milestone 1 task 45: safeguarding case alerts (OPS-09), only while the
  // reader is still a safeguarding officer.
  'services.safeguarding_case_assigned': { role: 'safeguarding_officer' },
  // Milestone 1 task 28: an accepted applicant not enrolled yet, only while
  // the reader is still a counsellor (franchise) or an admissions officer (HQ).
  'sis.enrollment_on_hold_franchise': { role: 'counsellor' },
  'sis.enrollment_on_hold_hq': { role: 'admissions_officer' },
  // Milestone 1 task 28c: a held applicant's intake closes soon.
  'sis.enrollment_window_closing_hq': { role: 'admissions_officer' },
};

/** Every in-app template version in code, keyed by templateKey(). */
export const IN_APP_TEMPLATES: Readonly<Record<string, InAppTemplateContent>> = {
  // A role was added to the person's account (account-security notice; the
  // email of migration 20261220004100; in-app row in 20261222059100).
  [templateKey('identity.role_granted', 1, 'en')]: {
    code: 'identity.role_granted',
    versionNo: 1,
    locale: 'en',
    title: 'A role was added to your account',
    text:
      'The role "{{roleName}}" was added to your IVU account. ' +
      'If you did not expect this, contact your administrator at once.',
    variables: { roleName: 'catalog_name' },
  },
  // An HQ privileged holder's removal was asked for (Milestone 1 task 4):
  // IDs and counts only, never who is removed or who asked.
  [templateKey('identity.privileged_removal_requested', 1, 'en')]: {
    code: 'identity.privileged_removal_requested',
    versionNo: 1,
    locale: 'en',
    title: 'Removal of an HQ privileged role requested',
    text:
      'An HQ staff administrator asked to remove the privileged roles of an HQ staff member ' +
      '(request {{requestId}}). The removal needs the approval of a privacy officer or a ' +
      'security auditor within 24 hours. Removal requests naming this person in the last 7 ' +
      'days: {{recentRequests}}. Suspected takeover of a privacy officer or security auditor: ' +
      '{{namesApprover}}.',
    variables: { requestId: 'id', recentRequests: 'count', namesApprover: 'flag' },
  },
  // A break-glass grant ended and needs an independent review (Milestone 1
  // task 57, TEN-05): the review id only.
  [templateKey('identity.break_glass_review_due', 1, 'en')]: {
    code: 'identity.break_glass_review_due',
    versionNo: 1,
    locale: 'en',
    title: 'Emergency access ended: review needed',
    text:
      'An emergency (break-glass) access grant has ended (review {{reviewId}}). Check that it ' +
      'was used only for its stated purpose and record the outcome.',
    variables: { reviewId: 'id' },
  },
  // A bulk export was requested (Milestone 1 task 57, threat model Q-6): the
  // export id and its size only.
  [templateKey('identity.bulk_export_requested', 1, 'en')]: {
    code: 'identity.bulk_export_requested',
    versionNo: 1,
    locale: 'en',
    title: 'Bulk data export requested',
    text:
      'A bulk data export was requested (export {{exportId}}): data of {{subjectCount}} people ' +
      'across {{tenantCount}} tenants. It needs a second approver within 72 hours.',
    variables: { exportId: 'id', subjectCount: 'count', tenantCount: 'count' },
  },
  // A safeguarding case was routed to an officer (Milestone 1 task 45,
  // OPS-09): the case id only, never its content.
  [templateKey('services.safeguarding_case_assigned', 1, 'en')]: {
    code: 'services.safeguarding_case_assigned',
    versionNo: 1,
    locale: 'en',
    title: 'New safeguarding case',
    text:
      'A safeguarding case has been assigned to you (case {{caseId}}). Open the safeguarding ' +
      'queue to read it.',
    variables: { caseId: 'id' },
  },
  // Admissions decisions and offers to the applicant (Milestone 1 task 27,
  // CMS-ADM-04): no values (the notice's subject names the application
  // notice); the reasons stay behind the page.
  [templateKey('admissions.offer_issued', 1, 'en')]: {
    code: 'admissions.offer_issued',
    versionNo: 1,
    locale: 'en',
    title: 'You have an offer',
    text: 'You have an offer of a place. Please accept or decline it before it expires.',
    variables: {},
  },
  [templateKey('admissions.offer_accepted', 1, 'en')]: {
    code: 'admissions.offer_accepted',
    versionNo: 1,
    locale: 'en',
    title: 'Offer accepted',
    text: 'You accepted the offer of a place. We will tell you about the next steps.',
    variables: {},
  },
  [templateKey('admissions.offer_declined', 1, 'en')]: {
    code: 'admissions.offer_declined',
    versionNo: 1,
    locale: 'en',
    title: 'Offer declined',
    text: 'You declined the offer of a place. This application is closed; you may apply again for a later intake.',
    variables: {},
  },
  [templateKey('admissions.offer_expired', 1, 'en')]: {
    code: 'admissions.offer_expired',
    versionNo: 1,
    locale: 'en',
    title: 'Offer expired',
    text: 'The offer of a place expired before it was answered.',
    variables: {},
  },
  [templateKey('admissions.offer_withdrawn', 1, 'en')]: {
    code: 'admissions.offer_withdrawn',
    versionNo: 1,
    locale: 'en',
    title: 'Offer withdrawn',
    text: 'The offer of a place was withdrawn. Open the application to see the reason.',
    variables: {},
  },
  [templateKey('admissions.condition_decided', 1, 'en')]: {
    code: 'admissions.condition_decided',
    versionNo: 1,
    locale: 'en',
    title: 'Offer condition reviewed',
    text: 'A condition of your offer was reviewed. Open the application to see the result.',
    variables: {},
  },
  [templateKey('admissions.application_under_review', 1, 'en')]: {
    code: 'admissions.application_under_review',
    versionNo: 1,
    locale: 'en',
    title: 'Application under review',
    text: 'Your application is under review. We will tell you when a decision is made.',
    variables: {},
  },
  [templateKey('admissions.application_waitlisted', 1, 'en')]: {
    code: 'admissions.application_waitlisted',
    versionNo: 1,
    locale: 'en',
    title: 'On the waiting list',
    text: 'Your application is on the waiting list. We will tell you when a decision is made.',
    variables: {},
  },
  [templateKey('admissions.application_rejected', 1, 'en')]: {
    code: 'admissions.application_rejected',
    versionNo: 1,
    locale: 'en',
    title: 'Decision on your application',
    text: 'We cannot offer you a place. Open the application to see the reason. You may appeal within 30 days.',
    variables: {},
  },
  [templateKey('admissions.appeal_received', 1, 'en')]: {
    code: 'admissions.appeal_received',
    versionNo: 1,
    locale: 'en',
    title: 'Appeal received',
    text: 'We received your appeal. Someone who took no part in the decision will review it.',
    variables: {},
  },
  [templateKey('admissions.appeal_upheld', 1, 'en')]: {
    code: 'admissions.appeal_upheld',
    versionNo: 1,
    locale: 'en',
    title: 'Appeal upheld',
    text: 'Your appeal was upheld. Your application is under review again.',
    variables: {},
  },
  [templateKey('admissions.appeal_dismissed', 1, 'en')]: {
    code: 'admissions.appeal_dismissed',
    versionNo: 1,
    locale: 'en',
    title: 'Appeal not upheld',
    text: 'Your appeal was not upheld. Open the application to see the reason.',
    variables: {},
  },
  // An accepted applicant could not be enrolled yet (Milestone 1 task 28,
  // owner decision 2026-12-24): no value and no reason; the notice's
  // subject names the alert, and the page behind it the application.
  [templateKey('sis.enrollment_on_hold_franchise', 1, 'en')]: {
    code: 'sis.enrollment_on_hold_franchise',
    versionNo: 1,
    locale: 'en',
    title: 'An accepted applicant is not enrolled yet',
    text: 'An applicant accepted their offer, but could not be enrolled yet. HQ admissions has been told.',
    variables: {},
  },
  [templateKey('sis.enrollment_on_hold_hq', 1, 'en')]: {
    code: 'sis.enrollment_on_hold_hq',
    versionNo: 1,
    locale: 'en',
    title: 'An accepted applicant is not enrolled yet',
    text: 'An applicant accepted their offer, but could not be enrolled yet. Open the admissions queue to see what is needed.',
    variables: {},
  },
  // Franchise renewal messages (Milestone 1 task 50, FMS-10): ids and a
  // day count only.
  [templateKey('franchise.renewal_reminder', 1, 'en')]: {
    code: 'franchise.renewal_reminder',
    versionNo: 1,
    locale: 'en',
    title: 'Franchise agreement renewal due',
    text:
      'A franchise agreement (version {{versionId}}) expires in {{daysLeft}} days. Its renewal ' +
      'needs open remediation put right and a fresh teach-out funding check.',
    variables: { versionId: 'id', daysLeft: 'count' },
  },
  [templateKey('franchise.agreement_lapsed', 1, 'en')]: {
    code: 'franchise.agreement_lapsed',
    versionNo: 1,
    locale: 'en',
    title: 'Franchise agreement expired',
    text:
      'A franchise agreement (version {{versionId}}) has expired without a renewal. Record the ' +
      'franchise expiry with a second HQ person; students keep their access.',
    variables: { versionId: 'id' },
  },
  [templateKey('franchise.remediation_overdue', 1, 'en')]: {
    code: 'franchise.remediation_overdue',
    versionNo: 1,
    locale: 'en',
    title: 'Remediation item overdue',
    text: 'A remediation item of a franchise renewal (item {{itemId}}) is past its due date.',
    variables: { itemId: 'id' },
  },
  // Milestone 1 task 30: a student's transfer is complete (OPS-06).
  [templateKey('sis.transfer_completed', 1, 'en')]: {
    code: 'sis.transfer_completed',
    versionNo: 1,
    locale: 'en',
    title: 'Your transfer is complete',
    text:
      'Your transfer to another IVU study centre is complete. Your completed courses, grades ' +
      'and access stay as they were.',
    variables: {},
  },
  // Milestone 1 task 28c: a held accepted applicant's intake closes soon.
  [templateKey('sis.enrollment_window_closing_hq', 1, 'en')]: {
    code: 'sis.enrollment_window_closing_hq',
    versionNo: 1,
    locale: 'en',
    title: 'An accepted applicant may miss their intake',
    text:
      'An accepted applicant is not enrolled yet and the intake closes in {{daysLeft}} days. ' +
      'Open the admissions queue to see what is needed.',
    variables: { daysLeft: 'count' },
  },
  // Milestone 2 task 6: a refund succeeded (CMS-FIN-03).
  [templateKey('finance.refund_succeeded', 1, 'en')]: {
    code: 'finance.refund_succeeded',
    versionNo: 1,
    locale: 'en',
    title: 'Your refund is complete',
    text:
      'A refund to the payment method you paid with is complete. It may take a few days to ' +
      'show with your bank or card provider.',
    variables: {},
  },
};
