import { CALL_SCOPE_TOKEN_TYPE } from '@ivu/contracts';
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { createHash } from 'node:crypto';
import { HQ_TENANT_ID } from '../db/hq-tenant.js';
import { CallScopeSigner, CallScopeSigningError } from './call-scope-signer.js';

// The API side of the signed per-request scope (Milestone 2 task 18a). The
// gateway's verifier has the same rules (apps/ai-gateway call-scope-verifier).

const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const NOW = new Date('2027-01-17T10:00:00.000Z');
const BINDING = {
  callerClientId: 'ivu-ai-gateway-caller',
  idempotencyKey: 'key-00000001',
  body: { b: 2, a: 1 },
};
const tutoring = {
  tenantId: TENANT,
  personId: STUDENT,
  studentId: STUDENT,
  purpose: 'tutoring',
} as const;

async function keys() {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  const priv = { ...(await exportJWK(privateKey)), kid: 'scope-1' };
  const pub = { ...(await exportJWK(publicKey)), kid: 'scope-1' };
  return { privateText: JSON.stringify(priv), publicSet: createLocalJWKSet({ keys: [pub] }) };
}

describe('call scope signer (task 18a)', () => {
  it('signs a 60-second scope token the gateway can verify', async () => {
    const { privateText, publicSet } = await keys();
    const signer = await CallScopeSigner.fromJwkText(privateText, () => NOW);
    const token = await signer.sign(tutoring, BINDING);
    const { payload } = await jwtVerify(token, publicSet, {
      issuer: 'ivu-api',
      audience: 'ivu-ai-gateway',
      typ: CALL_SCOPE_TOKEN_TYPE,
      currentDate: NOW,
    });
    expect(payload).toMatchObject({
      tid: TENANT,
      pid: STUDENT,
      sid: STUDENT,
      pur: 'tutoring',
      cli: 'ivu-ai-gateway-caller',
      idk: 'key-00000001',
      // The same digest whatever the key order of the body.
      bsh: createHash('sha256').update('{"a":1,"b":2}').digest('base64url'),
    });
    expect(payload.exp! - payload.iat!).toBe(60);
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'EdDSA', kid: 'scope-1' });
  });

  it('never signs a scope the gateway would refuse', async () => {
    const signer = await CallScopeSigner.fromJwkText((await keys()).privateText, () => NOW);
    const other = '019b2a00-0000-7000-8000-000000000009';
    await expect(signer.sign({ ...tutoring, personId: other }, BINDING)).rejects.toThrow(
      CallScopeSigningError,
    );
    await expect(signer.sign({ ...tutoring, studentId: null }, BINDING)).rejects.toThrow(
      CallScopeSigningError,
    );
  });

  it('signs an evaluation only for the HQ tenant', async () => {
    const signer = await CallScopeSigner.fromJwkText((await keys()).privateText, () => NOW);
    const evaluation = { personId: null, studentId: null, purpose: 'evaluation' } as const;
    await expect(signer.sign({ ...evaluation, tenantId: TENANT }, BINDING)).rejects.toThrow(
      'only on the HQ tenant',
    );
    await expect(signer.sign({ ...evaluation, tenantId: HQ_TENANT_ID }, BINDING)).resolves.toMatch(
      /^ey/,
    );
  });

  it('never signs a malformed binding', async () => {
    const signer = await CallScopeSigner.fromJwkText((await keys()).privateText, () => NOW);
    await expect(signer.sign(tutoring, { ...BINDING, idempotencyKey: 'short' })).rejects.toThrow(
      CallScopeSigningError,
    );
  });

  it('refuses a key that is not an Ed25519 private JWK, without echoing it', async () => {
    await expect(CallScopeSigner.fromJwkText('not json')).rejects.toThrow('not JSON');
    const publicOnly = JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid: 'k' });
    await expect(CallScopeSigner.fromJwkText(publicOnly)).rejects.toThrow(
      'not an Ed25519 private JWK',
    );
  });
});
