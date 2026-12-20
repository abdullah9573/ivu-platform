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
};
