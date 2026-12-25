import {
  CALL_SCOPE_TOKEN_TYPE,
  CallScopeSchema,
  canonicalJson,
  IDEMPOTENCY_KEY_PATTERN,
  type CallScope,
} from '@ivu/contracts';
import { createHash, randomUUID } from 'node:crypto';
import { importJWK, SignJWT, type JWK } from 'jose';
import * as z from 'zod';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';

// The API side of the signed per-request scope (Milestone 2 task 18a;
// AGENTS.md section 4 "the tenant comes from verified identity"). A
// process that calls the AI gateway signs the tenant, person, student and
// purpose of each call, taken from its own verified request context, with
// its Ed25519 key; the gateway verifies the signature with the public key
// and takes the scope only from the token. The tutor runtime (task 35) is
// the first caller. The token lives 60 seconds, is bound to one request
// (caller, idempotency key, body digest) and is accepted once.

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

/** What one token is bound to (commit review of task 18a). */
export interface CallScopeBinding {
  /** The Keycloak client id the caller signs in to the gateway with. */
  readonly callerClientId: string;
  /** The request's Idempotency-Key header. */
  readonly idempotencyKey: string;
  /** The request body exactly as sent. */
  readonly body: unknown;
}

const CLIENT_ID = /^[a-z][a-z0-9-]{1,63}$/;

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

  /**
   * The token for one call: the scope, bound to the calling service, the
   * request's idempotency key and the exact body (its canonical JSON), so
   * it cannot be reused for another request; the gateway also accepts its
   * id once. Refuses a scope or binding the gateway would refuse.
   */
  async sign(scope: CallScope, binding: CallScopeBinding): Promise<string> {
    const checked = CallScopeSchema.safeParse(scope);
    if (!checked.success) throw new CallScopeSigningError('the scope breaks the call rules');
    // An evaluation runs only on the HQ tenant (synthetic data, task 18a).
    if (checked.data.purpose === 'evaluation' && checked.data.tenantId !== HQ_TENANT_ID) {
      throw new CallScopeSigningError('an evaluation runs only on the HQ tenant');
    }
    if (
      !CLIENT_ID.test(binding.callerClientId) ||
      !IDEMPOTENCY_KEY_PATTERN.test(binding.idempotencyKey)
    ) {
      throw new CallScopeSigningError('the caller or idempotency key is malformed');
    }
    const issuedAt = Math.floor(this.now().getTime() / 1000);
    return new SignJWT({
      tid: checked.data.tenantId,
      pid: checked.data.personId,
      sid: checked.data.studentId,
      pur: checked.data.purpose,
      cli: binding.callerClientId,
      idk: binding.idempotencyKey,
      bsh: createHash('sha256').update(canonicalJson(binding.body), 'utf8').digest('base64url'),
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
