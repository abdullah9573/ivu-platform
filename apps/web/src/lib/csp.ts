/** Settings of the Content Security Policy of one response. */
export interface CspOptions {
  /** A fresh random value for this response only. */
  nonce: string;
  /** The development server, which needs `eval` for React's debugging. */
  dev: boolean;
  /** The API origin the browser calls (CORS, bearer tokens only). */
  apiOrigin: string | undefined;
  /** The Keycloak origin: token, refresh and revocation calls, and the sign-out form POST. */
  keycloakOrigin: string | undefined;
  /** The storage origin of presigned document uploads (task 6), for the applicant journey. */
  uploadOrigin?: string | undefined;
}

/**
 * The origin of a configured URL, or undefined when the value is not an https URL (or an http URL
 * on localhost). A value that could add a directive (a space, a quote or a semicolon) is refused.
 */
export function originOf(value: string | undefined): string | undefined {
  if (!value || /[\s;'"]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    // Plain http only on this machine (local work); everything else must be https.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && local)
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The strict Content Security Policy (task 37; CONTRIBUTING.md section 4), set per response by
 * `src/proxy.ts`. Scripts run only with this response's nonce ('strict-dynamic' lets them load the
 * app's chunks), so an injected script cannot run. The browser connects only to the app, the API,
 * Keycloak and the document upload origin, and may post a form only to them. Style attributes stay allowed
 * (`style-src-attr`): React writes them, and they cannot run code.
 */
export function contentSecurityPolicy({
  nonce,
  dev,
  apiOrigin,
  keycloakOrigin,
  uploadOrigin,
}: CspOptions): string {
  const outside = [apiOrigin, keycloakOrigin, uploadOrigin].filter((o): o is string => Boolean(o));
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // The development server injects style tags without a nonce; a nonce would block them.
    dev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    ['connect-src', "'self'", ...new Set(outside)].join(' '),
    ['form-action', "'self'", ...(keycloakOrigin ? [keycloakOrigin] : [])].join(' '),
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
  ];
  return directives.join('; ');
}
