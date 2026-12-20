// Browsers drop tabs and newlines from a URL, so "/<tab>/host" would leave the site.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Links that come from data may only point inside this site. Anything else (another origin,
 * `//host`, `/\host`, `javascript:`) becomes the home page.
 */
export const safeHref = (href: string | null | undefined): string =>
  typeof href === 'string' && !CONTROL.test(href) && /^\/(?![/\\])/.test(href) ? href : '/';
