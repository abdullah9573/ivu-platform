import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { PrincipalKind } from './principal.js';

/**
 * Header `typ` of Keycloak access tokens when the client attribute
 * `access.token.header.type.rfc9068` is on (RFC 9068). ID tokens carry `JWT`,
 * so pinning this rejects an ID token used as an access token (IDN-2).
 */
export const ACCESS_TOKEN_HEADER_TYPE = 'at+jwt';
/** Keycloak's payload `typ` of access tokens; ID tokens carry `ID`. */
const ACCESS_TOKEN_PAYLOAD_TYPE = 'Bearer';
/** Compact JWS: three base64url parts. A cap stops oversized headers early. */
const MAX_TOKEN_LENGTH = 8192;

export interface AccessTokenVerifierOptions {
  readonly issuer: string;
  readonly personAudience: string;
  readonly serviceAudience: string;
  readonly personClientIds: readonly string[];
  readonly serviceClientIds: readonly string[];
  readonly algorithms: readonly string[];
  readonly clockToleranceSeconds: number;
  readonly maxTokenAgeSeconds: number;
  /** Key set: createRemoteJWKSet in the app, a local key set in tests. */
  readonly keySet: JWTVerifyGetKey;
  readonly now: () => Date;
}

/** What a verified access token says. Identity only: no roles, no tenants. */
export interface VerifiedAccessToken {
  readonly kind: PrincipalKind;
  readonly issuer: string;
  readonly subject: string;
  readonly clientId: string;
  /** Keycloak session (`sid`); always present on person tokens. */
  readonly sessionId: string | undefined;
  readonly issuedAt: Date;
  /** `auth_time`: when the person last actively signed in. */
  readonly authenticatedAt: Date | undefined;
  readonly acr: string | undefined;
  readonly amr: readonly string[];
  /**
   * The `email` claim, present only where the realm maps it (the applicant
   * client, for registration; Milestone 1 task 2). Identity, never a role.
   */
  readonly email: string | undefined;
  /** The `email_verified` claim: true only when Keycloak verified the email. */
  readonly emailVerified: boolean | undefined;
}

/**
 * Why a token was refused. Logged for diagnosis; never sent to the caller
 * (the response is a plain 401) and never logged with the token itself.
 */
export type InvalidTokenReason =
  | 'malformed'
  | 'algorithm'
  | 'key'
  | 'signature'
  | 'expired'
  | 'issuer'
  | 'audience'
  | 'client'
  | 'type'
  | 'claims';

export class InvalidTokenError extends Error {
  override readonly name = 'InvalidTokenError';

  constructor(readonly reason: InvalidTokenReason) {
    super(`Access token refused: ${reason}`);
  }
}

/** The signing keys could not be fetched: the caller may retry (503). */
export class AuthUnavailableError extends Error {
  override readonly name = 'AuthUnavailableError';

  constructor() {
    super('Signing keys are unavailable');
  }
}

/**
 * Verifies Keycloak access tokens with jose (threat model IDN-2, IDN-9):
 * signature against the realm key set, allowed algorithms only, exact issuer,
 * header typ `at+jwt` and payload typ `Bearer`, exactly one of the person or
 * service audiences, an `azp` client allowed for that audience, a small clock
 * skew and a maximum age from `iat`.
 */
export class AccessTokenVerifier {
  private readonly keySet: JWTVerifyGetKey;

  constructor(private readonly options: AccessTokenVerifierOptions) {
    this.keySet = guardKeySet(options.keySet);
  }

  async verify(token: string): Promise<VerifiedAccessToken> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw new InvalidTokenError('malformed');
    }
    const { options } = this;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keySet, {
        issuer: options.issuer,
        audience: [options.personAudience, options.serviceAudience],
        algorithms: [...options.algorithms],
        typ: ACCESS_TOKEN_HEADER_TYPE,
        clockTolerance: options.clockToleranceSeconds,
        maxTokenAge: options.maxTokenAgeSeconds,
        requiredClaims: ['exp', 'iat', 'sub', 'azp'],
        currentDate: options.now(),
      }));
    } catch (error) {
      throw translate(error);
    }
    return this.readClaims(payload);
  }

  private readClaims(payload: JWTPayload): VerifiedAccessToken {
    const { options } = this;
    if (payload.typ !== ACCESS_TOKEN_PAYLOAD_TYPE) throw new InvalidTokenError('type');

    const audiences = typeof payload.aud === 'string' ? [payload.aud] : (payload.aud ?? []);
    const forPerson = audiences.includes(options.personAudience);
    const forService = audiences.includes(options.serviceAudience);
    if (forPerson === forService) throw new InvalidTokenError('audience');
    const kind: PrincipalKind = forPerson ? 'person' : 'service';

    const clientId = payload.azp;
    const allowedClients = kind === 'person' ? options.personClientIds : options.serviceClientIds;
    if (typeof clientId !== 'string' || !allowedClients.includes(clientId)) {
      throw new InvalidTokenError('client');
    }

    const {
      sub,
      iat,
      sid,
      auth_time: authTime,
      acr,
      amr,
      email,
      email_verified: emailVerified,
    } = payload;
    if (typeof sub !== 'string' || sub.length === 0 || typeof iat !== 'number') {
      throw new InvalidTokenError('claims');
    }
    if (kind === 'person' && (typeof sid !== 'string' || sid.length === 0)) {
      throw new InvalidTokenError('claims');
    }
    // The sign-in time decides the token cut-off and step-up (task 3 review
    // R2-S1): a person token without it is refused; the database check still
    // falls back to the issue time as a second wall.
    if (kind === 'person' && typeof authTime !== 'number') {
      throw new InvalidTokenError('claims');
    }
    if (sid !== undefined && typeof sid !== 'string') throw new InvalidTokenError('claims');
    if (authTime !== undefined && typeof authTime !== 'number') {
      throw new InvalidTokenError('claims');
    }
    if (acr !== undefined && typeof acr !== 'string') throw new InvalidTokenError('claims');
    if (
      amr !== undefined &&
      !(Array.isArray(amr) && amr.every((value) => typeof value === 'string'))
    ) {
      throw new InvalidTokenError('claims');
    }

    // Email claims (registration only, IDN-3): a claim of the wrong type is
    // a malformed token, never silently dropped.
    if (email !== undefined && (typeof email !== 'string' || email.length > 320)) {
      throw new InvalidTokenError('claims');
    }
    if (emailVerified !== undefined && typeof emailVerified !== 'boolean') {
      throw new InvalidTokenError('claims');
    }

    return {
      kind,
      issuer: options.issuer,
      subject: sub,
      clientId,
      sessionId: sid,
      issuedAt: new Date(iat * 1000),
      authenticatedAt: authTime === undefined ? undefined : new Date(authTime * 1000),
      acr,
      amr: (amr as string[] | undefined) ?? [],
      email,
      emailVerified,
    };
  }
}

/** Marks a failure to obtain the signing keys (network, HTTP status, bad JSON). */
class KeySetUnavailable extends Error {
  override readonly name = 'KeySetUnavailable';
}

/**
 * Only "no key for this token" is the token's fault (401). Any other failure
 * while getting keys (HTTP 500, a body that is not a key set, a timeout, a
 * network error) means we cannot judge the token: 503, never 401 or a pass.
 */
function guardKeySet(keySet: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await keySet(header, token);
    } catch (error) {
      if (
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWKSMultipleMatchingKeys ||
        error instanceof errors.JOSENotSupported
      ) {
        throw error;
      }
      throw new KeySetUnavailable();
    }
  };
}

function translate(error: unknown): Error {
  if (error instanceof KeySetUnavailable) return new AuthUnavailableError();
  if (error instanceof errors.JWTExpired) return new InvalidTokenError('expired');
  if (error instanceof errors.JWTClaimValidationFailed) {
    switch (error.claim) {
      case 'iss':
        return new InvalidTokenError('issuer');
      case 'aud':
        return new InvalidTokenError('audience');
      case 'typ':
        return new InvalidTokenError('type');
      case 'azp':
        return new InvalidTokenError('client');
      default:
        return new InvalidTokenError('claims');
    }
  }
  if (error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported) {
    return new InvalidTokenError('algorithm');
  }
  if (
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys
  ) {
    return new InvalidTokenError('key');
  }
  if (error instanceof errors.JWSSignatureVerificationFailed) {
    return new InvalidTokenError('signature');
  }
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) {
    return new AuthUnavailableError();
  }
  if (error instanceof errors.JOSEError) return new InvalidTokenError('malformed');
  // Anything else came from fetching the key set (network, HTTP status).
  return new AuthUnavailableError();
}
