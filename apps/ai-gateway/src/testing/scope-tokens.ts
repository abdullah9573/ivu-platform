import { CALL_SCOPE_TOKEN_TYPE, type CallScope } from '@ivu/contracts';
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from 'jose';
import { randomUUID } from 'node:crypto';

/** A test signer of scope tokens with its public key set, like the API's. */
export interface ScopeTokenKit {
  readonly jwks: JSONWebKeySet;
  sign(scope: CallScope, options?: { lifetimeSeconds?: number; typ?: string }): Promise<string>;
}

/** A fresh Ed25519 key pair and a signer of scope tokens for tests. */
export async function scopeTokenKit(kid = 'scope-test-1'): Promise<ScopeTokenKit> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA' };
  return {
    jwks: { keys: [jwk] },
    sign: (scope, options = {}) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        tid: scope.tenantId,
        pid: scope.personId,
        sid: scope.studentId,
        pur: scope.purpose,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid, typ: options.typ ?? CALL_SCOPE_TOKEN_TYPE })
        .setIssuer('ivu-api')
        .setAudience('ivu-ai-gateway')
        .setIssuedAt(now)
        .setExpirationTime(now + (options.lifetimeSeconds ?? 60))
        .setJti(randomUUID())
        .sign(privateKey);
    },
  };
}
