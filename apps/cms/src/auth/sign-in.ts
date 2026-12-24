import { SignJWT, jwtVerify } from 'jose';
import type { CmsSettings } from '../config/cms-env';
import type { JWTVerifyGetKey } from 'jose';
import {
  authorizationUrl,
  cmsPermissionsOf,
  exchangeCode,
  newAuthorizationRequest,
  verifyAccessToken,
} from './keycloak';
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  cookieName,
  cookieValue,
  signSession,
} from './session';

// The /admin-auth routes' work (Milestone 1 task 33): start a Keycloak
// sign-in, finish it into a CMS session, and sign out. The state and PKCE
// verifier wait in a short signed cookie (five minutes) between the two
// steps, so a callback without the browser that started it is refused.

/** The cookie that carries the state and verifier between the two steps. */
export const PENDING_COOKIE = 'ivu_cms_sign_in';
const PENDING_TTL_SECONDS = 300;

/** A response the route returns: a redirect, the signed-in page, or a refusal. */
export interface SignInResponse {
  readonly status: 200 | 302 | 403;
  readonly location?: string;
  readonly cookies: readonly string[];
}

// SameSite=Strict for the session (no cross-site request carries it); the
// pending cookie is Lax, as it must come back on Keycloak's redirect to the
// callback. Both host-only, `__Host-` on HTTPS.
function cookie(
  settings: CmsSettings,
  base: string,
  value: string,
  maxAge: number,
  sameSite: 'Strict' | 'Lax',
): string {
  const secure = settings.serverUrl.startsWith('https:') ? '; Secure' : '';
  const name = cookieName(base, settings.serverUrl);
  return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure}`;
}

function key(settings: CmsSettings): Uint8Array {
  return new TextEncoder().encode(settings.sessionSecret);
}

/** Starts a sign-in: the Keycloak redirect and the pending cookie. */
export async function startSignIn(settings: CmsSettings): Promise<SignInResponse> {
  const request = newAuthorizationRequest();
  const pending = await new SignJWT({ state: request.state, verifier: request.verifier })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('ivu-cms-sign-in')
    .setIssuedAt()
    .setExpirationTime(`${PENDING_TTL_SECONDS}s`)
    .sign(key(settings));
  return {
    status: 302,
    location: authorizationUrl(settings, request),
    cookies: [cookie(settings, PENDING_COOKIE, pending, PENDING_TTL_SECONDS, 'Lax')],
  };
}

async function pendingOf(
  settings: CmsSettings,
  cookies: string | null,
): Promise<{ state: string; verifier: string } | null> {
  const token = cookieValue(cookies, cookieName(PENDING_COOKIE, settings.serverUrl));
  if (token === undefined) return null;
  try {
    const { payload } = await jwtVerify(token, key(settings), {
      algorithms: ['HS256'],
      audience: 'ivu-cms-sign-in',
    });
    const { state, verifier } = payload as { state?: unknown; verifier?: unknown };
    return typeof state === 'string' && typeof verifier === 'string' ? { state, verifier } : null;
  } catch {
    return null;
  }
}

/**
 * Finishes a sign-in: checks the state, exchanges the code, checks the
 * token, reads the person's CMS codes and sets the session. A person
 * without a CMS code is refused (403) and gets no session.
 */
export async function finishSignIn(
  settings: CmsSettings,
  query: URLSearchParams,
  cookies: string | null,
  fetchFn: typeof fetch = fetch,
  keys?: JWTVerifyGetKey,
): Promise<SignInResponse> {
  const cleared = cookie(settings, PENDING_COOKIE, '', 0, 'Lax');
  const pending = await pendingOf(settings, cookies);
  const code = query.get('code');
  if (pending === null || code === null || query.get('state') !== pending.state) {
    return { status: 403, cookies: [cleared] };
  }
  try {
    const token = await exchangeCode(settings, code, pending.verifier, fetchFn);
    const personId = await verifyAccessToken(settings, token, keys);
    const permissions = await cmsPermissionsOf(settings, token, fetchFn);
    if (permissions.length === 0) return { status: 403, cookies: [cleared] };
    const session = await signSession({ personId, permissions }, settings.sessionSecret);
    // A page of our own sends the browser on to the admin, so the next
    // request is a same-site navigation that carries the Strict cookie
    // (a redirect would still count as Keycloak's cross-site request).
    return {
      status: 200,
      location: `${settings.serverUrl}/admin`,
      cookies: [cleared, cookie(settings, SESSION_COOKIE, session, SESSION_TTL_SECONDS, 'Strict')],
    };
  } catch {
    return { status: 403, cookies: [cleared] };
  }
}

/** Signs out: the session goes, then Keycloak's own sign-out. */
export function signOut(settings: CmsSettings): SignInResponse {
  const url = new URL(`${settings.keycloakIssuer}/protocol/openid-connect/logout`);
  url.searchParams.set('client_id', settings.keycloakClientId);
  return {
    status: 302,
    location: url.toString(),
    cookies: [cookie(settings, SESSION_COOKIE, '', 0, 'Strict')],
  };
}

const SIGNED_IN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta http-equiv="refresh" content="0;url=/admin"><title>Signed in</title></head>' +
  '<body><p>Signed in. <a href="/admin">Continue to the website CMS</a>.</p></body></html>';

/** Turns a SignInResponse into a fetch Response. */
export function toResponse(result: SignInResponse): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  for (const value of result.cookies) headers.append('set-cookie', value);
  if (result.status === 302 && result.location !== undefined) {
    headers.set('location', result.location);
  }
  if (result.status === 200) {
    headers.set('content-type', 'text/html; charset=utf-8');
    headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    return new Response(SIGNED_IN_PAGE, { status: 200, headers });
  }
  return new Response(result.status === 403 ? 'Access to the website CMS is refused.' : null, {
    status: result.status,
    headers,
  });
}
