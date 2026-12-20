import type { EmailTemplateContent } from './email-templates.js';

// Renders a template version at send time (data model 2.15: no message body
// with personal data is stored). Values replace `{{name}}` placeholders;
// every declared variable must be given and no other may be, so a missing
// value never sends a half-filled message. Control characters are removed
// from every value (no header or line injection through the subject), and
// a value is capped in length.

const PLACEHOLDER = /\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g;
/** Longest value put into a message. */
const MAX_VALUE_LENGTH = 500;

/** Thrown when the values do not match the template's variables. */
export class TemplateRenderError extends Error {
  override readonly name = 'TemplateRenderError';
}

/** A rendered message. */
export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
}

/** C0 and C1 control characters and the Unicode line separators. */
function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function clean(value: string, singleLine: boolean): string {
  let result = '';
  for (const char of value.normalize('NFC')) {
    const code = char.codePointAt(0)!;
    // A line feed is kept in the body only; every other control becomes a space.
    result += isControl(code) && (singleLine || code !== 0x0a) ? ' ' : char;
    if (result.length >= MAX_VALUE_LENGTH) break;
  }
  return result.slice(0, MAX_VALUE_LENGTH);
}

function fill(text: string, values: Readonly<Record<string, string>>, singleLine: boolean): string {
  return text.replace(PLACEHOLDER, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new TemplateRenderError('notifications.template_value_missing');
    return clean(value, singleLine);
  });
}

/** Fills a template version with the given values. */
export function renderEmail(
  template: EmailTemplateContent,
  values: Readonly<Record<string, string>>,
): RenderedEmail {
  const given = Object.keys(values).sort();
  const declared = [...template.variables].sort();
  if (given.length !== declared.length || given.some((name, index) => name !== declared[index])) {
    throw new TemplateRenderError('notifications.template_values_mismatch');
  }
  return {
    subject: fill(template.subject, values, true),
    text: fill(template.text, values, false),
  };
}
