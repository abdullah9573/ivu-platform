import { createHash, randomBytes } from 'node:crypto';
import { MeResponseSchema } from '@ivu/contracts';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { CMS_EDIT, CMS_PUBLISH } from '../access/roles';
import type { CmsSettings } from '../config/cms-env';

// Signing staff in through Keycloak (Milestone 1 task 33; the row: "admin
// sign-in through Keycloak staff accounts with MFA"; Payload local login is
// off). The authorization code flow with PKCE (S256) on the staff client;
// the access token is checked against the realm's keys (issuer, client,
// RFC 9068 type), then used once, server side, for the person's own
// GET /v1/me: the CMS codes come from the IVU role catalog, never from the
// CMS. The token is not kept. The IVU API decides which grants count (MFA
// for the CMS roles, standard grants, ended memberships); the CMS keeps
// only the codes it got.

/** How long a call to Keycloak or the IVU API may take during sign-in. */
const CALL_TIMEOUT_MS = 5_000;

/** The CMS codes the CMS takes from GET /v1/me. */
const CMS_CODES = new Set([CMS_EDIT, CMS_PUBLISH]);

/** A fresh PKCE verifier and its S256 challenge, and a state value. */
export function newAuthorizationRequest(): {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
} {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge, state: randomBytes(24).toString('base64url') };
}

/** Where the CMS's sign-in callback lives. */
export function callbackUrl(settings: CmsSettings): string {
  return `${settings.serverUrl}/admin-auth/callback`;
}

/** The Keycloak authorization URL for one sign-in. */
export function authorizationUrl(
  settings: CmsSettings,
  request: { readonly challenge: string; readonly state: string },
): string {
  const url = new URL(`${settings.keycloakIssuer}/protocol/openid-connect/auth`);
  url.searchParams.set('client_id', settings.keycloakClientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('redirect_uri', callbackUrl(settings));
  url.searchParams.set('state', request.state);
  url.searchParams.set('code_challenge', request.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** Exchanges the code for an access token (the staff client is public: PKCE only). */
export async function exchangeCode(
  settings: CmsSettings,
  code: string,
  verifier: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(`${settings.keycloakIssuer}/protocol/openid-connect/token`, {
    method: 'POST',
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl(settings),
      client_id: settings.keycloakClientId,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error('cms.sign_in_refused');
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== 'string') throw new Error('cms.sign_in_refused');
  return body.access_token;
}

let realmKeys: { readonly issuer: string; readonly keys: JWTVerifyGetKey } | undefined;

function keysOf(settings: CmsSettings): JWTVerifyGetKey {
  if (realmKeys?.issuer !== settings.keycloakIssuer) {
    realmKeys = {
      issuer: settings.keycloakIssuer,
      keys: createRemoteJWKSet(
        new URL(`${settings.keycloakIssuer}/protocol/openid-connect/certs`),
        {
          timeoutDuration: CALL_TIMEOUT_MS,
          cooldownDuration: 30_000,
        },
      ),
    };
  }
  return realmKeys.keys;
}

/** Checks a Keycloak access token of the staff client; returns its subject. */
export async function verifyAccessToken(
  settings: CmsSettings,
  token: string,
  keys: JWTVerifyGetKey | undefined = undefined,
): Promise<string> {
  const { payload, protectedHeader } = await jwtVerify(token, keys ?? keysOf(settings), {
    issuer: settings.keycloakIssuer,
    algorithms: ['RS256', 'ES256', 'PS256'],
    requiredClaims: ['exp', 'iat', 'sub', 'azp'],
  });
  if (protectedHeader.typ !== 'at+jwt' || payload.azp !== settings.keycloakClientId) {
    throw new Error('cms.sign_in_refused');
  }
  return payload.sub!;
}

/** The person's CMS codes on HQ, from their own GET /v1/me (only HQ publishes). */
export async function cmsPermissionsOf(
  settings: CmsSettings,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const response = await fetchFn(`${settings.apiBaseUrl}/v1/me`, {
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  if (!response.ok) throw new Error('cms.sign_in_refused');
  const me = MeResponseSchema.parse(await response.json());
  const codes = new Set<string>();
  for (const access of me.access) {
    if (access.tenantType !== 'hq' || access.appliesTo === 'object') continue;
    for (const code of access.permissions) if (CMS_CODES.has(code)) codes.add(code);
  }
  return [...codes].sort();
}
