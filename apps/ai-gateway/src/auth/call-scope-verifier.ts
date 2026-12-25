import {
  CALL_SCOPE_TOKEN_TYPE,
  CallScopeClaimsSchema,
  CallScopeSchema,
  type CallScope,
} from '@ivu/contracts';
import {
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';

// The signed per-request scope (Milestone 2 task 18a; AGENTS.md section 4
// "the tenant comes from verified identity, never from client input";
// commit security review of task 17). The API signs the tenant, person,
// student and purpose of each call with its own Ed25519 key, for at most 60
// seconds; the gateway holds only the public keys. The service token says
// which service calls; this token says for whom, and neither secret alone
// can make the gateway act for another tenant or student.

/** The issuer and audience of every scope token. */
export const CALL_SCOPE_ISSUER = 'ivu-api';
export const CALL_SCOPE_AUDIENCE = 'ivu-ai-gateway';
/** Longest life of a scope token, with the clock skew on top. */
export const MAX_AGE_SECONDS = 60;
const MAX_TOKEN_LENGTH = 4096;

/** A refused scope token; the reason is for logs only. */
export class InvalidCallScopeError extends Error {
  override readonly name = 'InvalidCallScopeError';

  constructor(readonly reason: 'malformed' | 'invalid' | 'claims' | 'binding' | 'replayed') {
    super(`call scope refused: ${reason}`);
  }
}

/** Options of the verifier. */
export interface CallScopeVerifierOptions {
  /** The API's public keys (Ed25519, each with a `kid`). */
  readonly keys: JSONWebKeySet | JWTVerifyGetKey;
  readonly clockToleranceSeconds: number;
  readonly now?: () => Date;
}

/** The most clock skew a scope token gets, whatever the sign-in setting. */
export const MAX_SCOPE_CLOCK_TOLERANCE_SECONDS = 5;

/** A token id: an opaque value such as a UUID, the replay guard's key. */
const TOKEN_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** What a verified token carries: the scope, what binds it to one request, and its id. */
export interface VerifiedCallScope {
  readonly scope: CallScope;
  /** The calling service, idempotency key and body digest the API signed. */
  readonly binding: {
    readonly callerClientId: string;
    readonly idempotencyKey: string;
    readonly bodyDigest: string;
  };
  /** The token id, accepted once (ScopeReplayGuard). */
  readonly tokenId: string;
}

/** Verifies scope tokens and returns the scope, binding and id they carry. */
export class CallScopeVerifier {
  private readonly keySet: JWTVerifyGetKey;

  constructor(private readonly options: CallScopeVerifierOptions) {
    this.keySet =
      typeof options.keys === 'function' ? options.keys : createLocalJWKSet(options.keys);
  }

  async verify(token: string): Promise<VerifiedCallScope> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw new InvalidCallScopeError('malformed');
    }
    const payload = await this.verifySignature(token);
    // A token may not outlive its maximum age even when its exp says so.
    if (
      typeof payload.exp !== 'number' ||
      typeof payload.iat !== 'number' ||
      payload.exp - payload.iat > MAX_AGE_SECONDS ||
      typeof payload.jti !== 'string' ||
      !TOKEN_ID.test(payload.jti)
    ) {
      throw new InvalidCallScopeError('claims');
    }
    const claims = CallScopeClaimsSchema.safeParse(payload);
    if (!claims.success) throw new InvalidCallScopeError('claims');
    const scope = CallScopeSchema.safeParse({
      tenantId: claims.data.tid,
      personId: claims.data.pid,
      studentId: claims.data.sid,
      purpose: claims.data.pur,
    });
    if (!scope.success) throw new InvalidCallScopeError('claims');
    return {
      scope: scope.data,
      binding: {
        callerClientId: claims.data.cli,
        idempotencyKey: claims.data.idk,
        bodyDigest: claims.data.bsh,
      },
      tokenId: payload.jti,
    };
  }

  /** The payload of a token signed by one of the API's keys, or a refusal. */
  private async verifySignature(token: string): Promise<JWTPayload> {
    try {
      const { payload } = await jwtVerify(token, this.keySet, {
        issuer: CALL_SCOPE_ISSUER,
        audience: CALL_SCOPE_AUDIENCE,
        algorithms: ['EdDSA'],
        typ: CALL_SCOPE_TOKEN_TYPE,
        maxTokenAge: MAX_AGE_SECONDS,
        clockTolerance: Math.min(
          this.options.clockToleranceSeconds,
          MAX_SCOPE_CLOCK_TOLERANCE_SECONDS,
        ),
        requiredClaims: ['exp', 'iat', 'jti'],
        currentDate: (this.options.now ?? (() => new Date()))(),
      });
      return payload;
    } catch {
      throw new InvalidCallScopeError('invalid');
    }
  }
}
