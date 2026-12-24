import { SignJWT, jwtVerify } from 'jose';

// The CMS's own sign-in session (Milestone 1 task 33). After a Keycloak
// sign-in, the CMS keeps a short signed cookie (HS256, its own key) with
// the person and the CMS codes the IVU API gave for them. It lasts ten
// minutes and is never renewed in place: the next request after that goes
// back through Keycloak, so an offboarded staff member (account disabled in
// Keycloak, grants ended) loses the admin within the session's life. No
// Keycloak or IVU token is kept.

/** The session cookie's base name (host-only, HttpOnly, SameSite=Strict). */
export const SESSION_COOKIE = 'ivu_cms_session';

/**
 * A cookie's name for the CMS's address: with the `__Host-` prefix on
 * HTTPS (Secure, Path=/, no Domain: the browser refuses it otherwise, so no
 * sibling host can plant or read it), plain on local HTTP.
 */
export function cookieName(base: string, serverUrl: string): string {
  return serverUrl.startsWith('https:') ? `__Host-${base}` : base;
}

/** How long a session lasts, in seconds. */
export const SESSION_TTL_SECONDS = 600;

const ISSUER = 'ivu-cms';
const AUDIENCE = 'ivu-cms-admin';

/** What a session says about its holder. */
export interface CmsSession {
  /** The Keycloak subject (the IVU person id). */
  readonly personId: string;
  /** The CMS codes of the IVU role catalog the person held at sign-in. */
  readonly permissions: readonly string[];
}

function keyOf(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

/** Signs a session for `session`, valid for SESSION_TTL_SECONDS from `now`. */
export async function signSession(
  session: CmsSession,
  secret: string,
  now: Date = new Date(),
): Promise<string> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  return new SignJWT({ permissions: [...session.permissions] })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(session.personId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + SESSION_TTL_SECONDS)
    .sign(keyOf(secret));
}

/** The session in a cookie value, or null when it is missing, forged or expired. */
export async function readSession(
  token: string | undefined,
  secret: string,
  now: Date = new Date(),
): Promise<CmsSession | null> {
  if (token === undefined || token.length === 0 || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, keyOf(secret), {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: AUDIENCE,
      currentDate: now,
      maxTokenAge: SESSION_TTL_SECONDS,
    });
    const permissions = payload.permissions;
    if (
      typeof payload.sub !== 'string' ||
      !Array.isArray(permissions) ||
      !permissions.every((code) => typeof code === 'string')
    ) {
      return null;
    }
    return { personId: payload.sub, permissions: permissions as string[] };
  } catch {
    return null;
  }
}

/** The value of one cookie in a Cookie header. */
export function cookieValue(header: string | null, name: string): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}
