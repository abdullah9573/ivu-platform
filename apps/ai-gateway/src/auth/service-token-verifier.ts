import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

// Sign-in of the services that call the gateway (SEC-01; threat model
// IDN-2, IDN-9; the rules of the API's access-token verifier): a Keycloak
// access token signed by the realm, allowed algorithms only, the exact
// issuer, header typ `at+jwt` and payload typ `Bearer`, the gateway's own
// audience (so a token minted for the API is refused here), an `azp` client
// on the allow-list, a small clock skew and a maximum age.

/** Header `typ` of Keycloak access tokens (RFC 9068); ID tokens carry `JWT`. */
const ACCESS_TOKEN_HEADER_TYPE = 'at+jwt';
const MAX_TOKEN_LENGTH = 8192;

/** How tokens are checked. */
export interface ServiceTokenVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly callerClientIds: readonly string[];
  readonly algorithms: readonly string[];
  readonly clockToleranceSeconds: number;
  readonly maxTokenAgeSeconds: number;
  /** createRemoteJWKSet in the app, a local key set in tests. */
  readonly keySet: JWTVerifyGetKey;
  readonly now?: () => Date;
}

/** A verified calling service. */
export interface VerifiedService {
  readonly clientId: string;
  readonly subject: string;
}

/** A refused token; the reason is for logs only, never sent to the caller. */
export class InvalidServiceTokenError extends Error {
  override readonly name = 'InvalidServiceTokenError';

  constructor(readonly reason: 'malformed' | 'invalid' | 'client' | 'type') {
    super(`service token refused: ${reason}`);
  }
}

/** The signing keys could not be fetched: the caller may retry (503). */
export class SigningKeysUnavailableError extends Error {
  override readonly name = 'SigningKeysUnavailableError';
}

/** Verifies the service tokens of gateway callers. */
export class ServiceTokenVerifier {
  constructor(private readonly options: ServiceTokenVerifierOptions) {}

  async verify(token: string): Promise<VerifiedService> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw new InvalidServiceTokenError('malformed');
    }
    const { options } = this;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, options.keySet, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: [...options.algorithms],
        typ: ACCESS_TOKEN_HEADER_TYPE,
        clockTolerance: options.clockToleranceSeconds,
        maxTokenAge: options.maxTokenAgeSeconds,
        requiredClaims: ['exp', 'iat', 'sub', 'azp'],
        currentDate: (options.now ?? (() => new Date()))(),
      }));
    } catch (error) {
      if (error instanceof errors.JWKSTimeout) throw new SigningKeysUnavailableError();
      throw new InvalidServiceTokenError('invalid');
    }
    if (payload.typ !== 'Bearer') throw new InvalidServiceTokenError('type');
    const { azp, sub } = payload;
    if (typeof azp !== 'string' || !options.callerClientIds.includes(azp)) {
      throw new InvalidServiceTokenError('client');
    }
    if (typeof sub !== 'string' || sub.length === 0) throw new InvalidServiceTokenError('invalid');
    return { clientId: azp, subject: sub };
  }
}
