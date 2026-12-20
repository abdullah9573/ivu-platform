// Browsers drop tabs and newlines from a URL, so "/<tab>/host" would leave the site.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Links that come from data may only point inside this site. Anything else (another origin,
 * `//host`, `/\host`, `javascript:`) becomes the home page.
 */
export const safeHref = (href: string | null | undefined): string =>
  typeof href === 'string' && !CONTROL.test(href) && /^\/(?![/\\])/.test(href) ? href : '/';

// A scheme ("javascript:", "data:", "https:") at the start of a URL.
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The link of a design-system `Button` or `NextStepCard` (SEC-05, web design alignment PR 2):
 * a relative link (`/fees`, `?page=2`, `#notes`, `lesson-7`) or an absolute `https:` URL.
 * Every other scheme (`javascript:`, `data:`, `http:`, `mailto:`), a scheme-relative `//host`
 * or `\host`, white space at either end and control characters give `undefined`, so the caller
 * renders no link at all instead of a dangerous one.
 */
export function buttonHref(href: string | null | undefined): string | undefined {
  // Browsers trim spaces and drop control characters, so " javascript:" would still run.
  if (typeof href !== 'string' || href === '' || CONTROL.test(href) || href.trim() !== href)
    return undefined;
  if (SCHEME.test(href)) {
    try {
      return new URL(href).protocol === 'https:' ? href : undefined;
    } catch {
      return undefined;
    }
  }
  // "//host" and "\host" (browsers read "\" as "/") leave the site without a scheme.
  return /^[/\\][/\\]/.test(href) || href.startsWith('\\') ? undefined : href;
}
