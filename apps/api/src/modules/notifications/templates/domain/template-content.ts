import { createHash } from 'node:crypto';

// The shape and identity of an email template version (data model 2.15;
// Milestone 1 task 7), shared by the template registries.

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
