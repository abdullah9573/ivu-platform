import { SignJWT, jwtVerify } from 'jose';
import type { CmsSettings } from '../config/cms-env';
import {
  authorizationUrl,
  cmsPermissionsOf,
  exchangeCode,
  newAuthorizationRequest,
  verifyAccessToken,
} from './keycloak';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, cookieValue, signSession } from './session';

// The /admin-auth routes' work (Milestone 1 task 33): start a Keycloak
// sign-in, finish it into a CMS session, and sign out. The state and PKCE
// verifier wait in a short signed cookie (five minutes) between the two
// steps, so a callback without the browser that started it is refused.

/** The cookie that carries the state and verifier between the two steps. */
export const PENDING_COOKIE = 'ivu_cms_sign_in';
const PENDING_TTL_SECONDS = 300;

/** A response the route returns: a redirect with cookies, or a refusal. */
export interface SignInResponse {
  readonly status: 302 | 403;
  readonly location?: string;
  readonly cookies: readonly string[];
}

function cookie(settings: CmsSettings, name: string, value: string, maxAge: number): string {
  const secure = settings.serverUrl.startsWith('https:') ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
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
    cookies: [cookie(settings, PENDING_COOKIE, pending, PENDING_TTL_SECONDS)],
  };
}

async function pendingOf(
  settings: CmsSettings,
  cookies: string | null,
): Promise<{ state: string; verifier: string } | null> {
  const token = cookieValue(cookies, PENDING_COOKIE);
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
): Promise<SignInResponse> {
  const cleared = cookie(settings, PENDING_COOKIE, '', 0);
  const pending = await pendingOf(settings, cookies);
  const code = query.get('code');
  if (pending === null || code === null || query.get('state') !== pending.state) {
    return { status: 403, cookies: [cleared] };
  }
  try {
    const token = await exchangeCode(settings, code, pending.verifier, fetchFn);
    const personId = await verifyAccessToken(settings, token);
    const permissions = await cmsPermissionsOf(settings, token, fetchFn);
    if (permissions.length === 0) return { status: 403, cookies: [cleared] };
    const session = await signSession({ personId, permissions }, settings.sessionSecret);
    return {
      status: 302,
      location: `${settings.serverUrl}/admin`,
      cookies: [cleared, cookie(settings, SESSION_COOKIE, session, SESSION_TTL_SECONDS)],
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
    cookies: [cookie(settings, SESSION_COOKIE, '', 0)],
  };
}

/** Turns a SignInResponse into a fetch Response. */
export function toResponse(result: SignInResponse): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  for (const value of result.cookies) headers.append('set-cookie', value);
  if (result.location !== undefined) headers.set('location', result.location);
  return new Response(result.status === 403 ? 'Access to the website CMS is refused.' : null, {
    status: result.status,
    headers,
  });
}
