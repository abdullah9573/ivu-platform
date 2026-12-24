// Whether a request may use the CMS session cookie (Milestone 1 task 33;
// commit review: cross-site request forgery). The cookie is SameSite=Strict
// already; this is the server's own check, as browsers send them:
// - an `Origin` header must be one of the CMS's own origins (Payload's
//   `csrf` list);
// - without one, `Sec-Fetch-Site` must be `same-origin` or `none` (typed
//   address, bookmark);
// - a top-level GET or HEAD navigation is allowed from anywhere: it changes
//   nothing (Payload's admin pages and reads only), and following a link to
//   the admin must work;
// - anything else, including a request with neither header (no browser
//   sends the cookie without them), gets no user.

/** True when the request may be authenticated by the session cookie. */
export function sameOriginRequest(
  headers: Headers,
  method: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  const origin = headers.get('origin');
  if (origin !== null) return allowedOrigins.includes(origin);
  const site = headers.get('sec-fetch-site');
  if (site === 'same-origin' || site === 'none') return true;
  const safe = method === undefined || method === 'GET' || method === 'HEAD';
  return safe && site !== null && headers.get('sec-fetch-mode') === 'navigate';
}
