import { sql } from 'drizzle-orm';
import { errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Database } from '../db/clients.js';

// The Keycloak back-channel logout feed of the session denylist (OpenID
// Connect Back-Channel Logout 1.0; decision log 2026-12-17; threat model
// IDN-4; Milestone 0 task 12). On logout, Keycloak posts a signed logout
// token (form field `logout_token`) to each client's back-channel URL. The
// token names the session (`sid`) or, without one, the user (`sub`); the
// API records it in core.session_revocations or as the account's token
// cut-off, so access tokens of that session are refused on their next
// request instead of living out their 5 minutes.
//
// Keycloak's logout token: header `typ: logout+jwt`, payload `typ: Logout`,
// `aud` = the client id, `events` with the back-channel logout event, `iat`,
// `exp` at most 2 minutes later, `jti`, `sub`, and `sid` when the client's
// "backchannel logout session required" is on. A logout token never holds
// a `nonce` (spec section 2.6).
//
// The public route `POST /v1/auth/backchannel-logout` (modules/identity,
// task 14) is authenticated by the token signature alone. The realm's
// `backchannel.logout.url` and "backchannel logout session required" on the
// web clients come in a separate realm pull request that the owner reviews
// (decision log 2026-12-19).

/** Injection token of the API's LogoutTokenVerifier (AuthModule). */
export const LOGOUT_TOKEN_VERIFIER = Symbol('LOGOUT_TOKEN_VERIFIER');

/** Header `typ` of a logout token (Keycloak TokenUtil.TOKEN_TYPE_JWT_LOGOUT_TOKEN). */
export const LOGOUT_TOKEN_HEADER_TYPE = 'logout+jwt';
/** The events member that marks a back-channel logout. */
export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const MAX_TOKEN_LENGTH = 8192;
/** Spec: logout tokens should expire within 2 minutes; older ones are refused. */
const MAX_TOKEN_AGE_SECONDS = 120;

/** Options of the verifier. */
export interface LogoutTokenVerifierOptions {
  readonly issuer: string;
  /** The web clients that receive logout tokens (their `aud`). */
  readonly clientIds: readonly string[];
  readonly algorithms: readonly string[];
  readonly clockToleranceSeconds: number;
  readonly keySet: JWTVerifyGetKey;
  readonly now: () => Date;
}

/** What a verified logout token says. */
export interface VerifiedLogoutToken {
  readonly issuer: string;
  readonly subject: string | undefined;
  readonly sessionId: string | undefined;
  readonly issuedAt: Date;
}

/** A refused logout token; the reason is for logs, never the token. */
export class InvalidLogoutTokenError extends Error {
  override readonly name = 'InvalidLogoutTokenError';

  constructor(readonly reason: 'malformed' | 'signature' | 'claims') {
    super(`Logout token refused: ${reason}`);
  }
}

/** Verifies Keycloak back-channel logout tokens with jose. */
export class LogoutTokenVerifier {
  constructor(private readonly options: LogoutTokenVerifierOptions) {}

  async verify(token: string): Promise<VerifiedLogoutToken> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw new InvalidLogoutTokenError('malformed');
    }
    const { options } = this;
    let payload;
    try {
      ({ payload } = await jwtVerify(token, options.keySet, {
        issuer: options.issuer,
        audience: [...options.clientIds],
        algorithms: [...options.algorithms],
        typ: LOGOUT_TOKEN_HEADER_TYPE,
        clockTolerance: options.clockToleranceSeconds,
        maxTokenAge: MAX_TOKEN_AGE_SECONDS,
        requiredClaims: ['iat', 'exp', 'jti', 'events'],
        currentDate: options.now(),
      }));
    } catch (error) {
      throw new InvalidLogoutTokenError(
        error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired
          ? 'claims'
          : 'signature',
      );
    }
    const { sub, sid, events, nonce, iat } = payload as Record<string, unknown>;
    const event =
      typeof events === 'object' && events !== null
        ? (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT]
        : undefined;
    if (typeof event !== 'object' || event === null || Array.isArray(event)) {
      throw new InvalidLogoutTokenError('claims');
    }
    if (nonce !== undefined || typeof iat !== 'number') throw new InvalidLogoutTokenError('claims');
    const subject = typeof sub === 'string' && sub.length > 0 ? sub : undefined;
    const sessionId = typeof sid === 'string' && sid.length > 0 ? sid : undefined;
    if (
      (sub !== undefined && subject === undefined) ||
      (sid !== undefined && sessionId === undefined)
    ) {
      throw new InvalidLogoutTokenError('claims');
    }
    if (subject === undefined && sessionId === undefined)
      throw new InvalidLogoutTokenError('claims');
    return { issuer: options.issuer, subject, sessionId, issuedAt: new Date(iat * 1000) };
  }
}

/**
 * Records a verified logout in the database (core.record_idp_logout): the
 * session on the denylist, or, without a session id, the account's cut-off.
 * @param db The `app_api` writer.
 */
export async function recordLogout(db: Database, logout: VerifiedLogoutToken): Promise<void> {
  await db.execute(
    sql`SELECT core.record_idp_logout(${logout.issuer}, ${logout.subject ?? null},
                                      ${logout.sessionId ?? null},
                                      ${logout.issuedAt.toISOString()}::timestamptz)`,
  );
}
