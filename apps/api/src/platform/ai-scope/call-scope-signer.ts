import { CALL_SCOPE_TOKEN_TYPE, CallScopeSchema, type CallScope } from '@ivu/contracts';
import { randomUUID } from 'node:crypto';
import { importJWK, SignJWT, type JWK } from 'jose';
import * as z from 'zod';

// The API side of the signed per-request scope (Milestone 2 task 18a;
// AGENTS.md section 4 "the tenant comes from verified identity"). A
// process that calls the AI gateway signs the tenant, person, student and
// purpose of each call, taken from its own verified request context, with
// its Ed25519 key; the gateway verifies the signature with the public key
// and takes the scope only from the token. The tutor runtime (task 35) is
// the first caller. The token lives 60 seconds and names one call.

/** The issuer and audience the gateway checks. */
const ISSUER = 'ivu-api';
const AUDIENCE = 'ivu-ai-gateway';
const LIFETIME_SECONDS = 60;

/** The private signing key: an Ed25519 JWK with its key id. */
export const CallScopeSigningJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  d: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  alg: z.literal('EdDSA').optional(),
  use: z.literal('sig').optional(),
});

/** Thrown for a scope the gateway would refuse: it is never signed. */
export class CallScopeSigningError extends Error {
  override readonly name = 'CallScopeSigningError';
}

/** Signs the scope token of one model call. */
export class CallScopeSigner {
  private constructor(
    private readonly key: Awaited<ReturnType<typeof importJWK>>,
    private readonly kid: string,
    private readonly now: () => Date,
  ) {}

  /** A signer from the JSON text of the private JWK (setting AI_CALL_SCOPE_SIGNING_JWK). */
  static async fromJwkText(
    text: string,
    now: () => Date = () => new Date(),
  ): Promise<CallScopeSigner> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CallScopeSigningError('the signing key is not JSON');
    }
    const jwk = CallScopeSigningJwkSchema.safeParse(parsed);
    if (!jwk.success)
      throw new CallScopeSigningError('the signing key is not an Ed25519 private JWK');
    const key = await importJWK(jwk.data as JWK, 'EdDSA');
    return new CallScopeSigner(key, jwk.data.kid, now);
  }

  /** The token for one call; refuses a scope that breaks the gateway's rules. */
  async sign(scope: CallScope): Promise<string> {
    const checked = CallScopeSchema.safeParse(scope);
    if (!checked.success) throw new CallScopeSigningError('the scope breaks the call rules');
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    return new SignJWT({
      tid: checked.data.tenantId,
      pid: checked.data.personId,
      sid: checked.data.studentId,
      pur: checked.data.purpose,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: this.kid, typ: CALL_SCOPE_TOKEN_TYPE })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + LIFETIME_SECONDS)
      .setJti(randomUUID())
      .sign(this.key);
  }
}
