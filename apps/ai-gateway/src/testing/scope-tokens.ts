import { CALL_SCOPE_TOKEN_TYPE, canonicalJson, type CallScope } from '@ivu/contracts';
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from 'jose';
import { createHash, randomUUID } from 'node:crypto';

/** What a test token is bound to: the calling service, the idempotency key and the body. */
export interface ScopeBinding {
  readonly callerClientId?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
}

/** Options of one test token. */
export interface ScopeTokenOptions {
  readonly lifetimeSeconds?: number;
  readonly typ?: string;
  readonly jti?: string;
  readonly binding?: ScopeBinding;
}

/** A test signer of scope tokens with its public key set, like the API's. */
export interface ScopeTokenKit {
  readonly jwks: JSONWebKeySet;
  sign(scope: CallScope, options?: ScopeTokenOptions): Promise<string>;
}

/** The body digest the API signs (SHA-256, base64url, of the canonical JSON). */
export function testBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('base64url');
}

/** A fresh Ed25519 key pair and a signer of scope tokens for tests. */
export async function scopeTokenKit(kid = 'scope-test-1'): Promise<ScopeTokenKit> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA' };
  return {
    jwks: { keys: [jwk] },
    sign: (scope, options = {}) => {
      const now = Math.floor(Date.now() / 1000);
      const binding = options.binding ?? {};
      return new SignJWT({
        tid: scope.tenantId,
        pid: scope.personId,
        sid: scope.studentId,
        pur: scope.purpose,
        cli: binding.callerClientId ?? 'ivu-ai-gateway-caller',
        idk: binding.idempotencyKey ?? 'test-key-000001',
        bsh: testBodyDigest(binding.body ?? {}),
      })
        .setProtectedHeader({ alg: 'EdDSA', kid, typ: options.typ ?? CALL_SCOPE_TOKEN_TYPE })
        .setIssuer('ivu-api')
        .setAudience('ivu-ai-gateway')
        .setIssuedAt(now)
        .setExpirationTime(now + (options.lifetimeSeconds ?? 60))
        .setJti(options.jti ?? randomUUID())
        .sign(privateKey);
    },
  };
}
