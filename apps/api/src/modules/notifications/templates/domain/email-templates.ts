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
};
