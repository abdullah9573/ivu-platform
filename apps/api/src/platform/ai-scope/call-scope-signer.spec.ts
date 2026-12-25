import { CALL_SCOPE_TOKEN_TYPE } from '@ivu/contracts';
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { CallScopeSigner, CallScopeSigningError } from './call-scope-signer.js';

// The API side of the signed per-request scope (Milestone 2 task 18a). The
// gateway's verifier has the same rules (apps/ai-gateway call-scope-verifier).

const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const NOW = new Date('2027-01-17T10:00:00.000Z');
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
    const token = await signer.sign(tutoring);
    const { payload } = await jwtVerify(token, publicSet, {
      issuer: 'ivu-api',
      audience: 'ivu-ai-gateway',
      typ: CALL_SCOPE_TOKEN_TYPE,
      currentDate: NOW,
    });
    expect(payload).toMatchObject({ tid: TENANT, pid: STUDENT, sid: STUDENT, pur: 'tutoring' });
    expect(payload.exp! - payload.iat!).toBe(60);
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'EdDSA', kid: 'scope-1' });
  });

  it('never signs a scope the gateway would refuse', async () => {
    const signer = await CallScopeSigner.fromJwkText((await keys()).privateText, () => NOW);
    const other = '019b2a00-0000-7000-8000-000000000009';
    await expect(signer.sign({ ...tutoring, personId: other })).rejects.toThrow(
      CallScopeSigningError,
    );
    await expect(signer.sign({ ...tutoring, studentId: null })).rejects.toThrow(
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
