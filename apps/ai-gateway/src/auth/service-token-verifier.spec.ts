import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { InvalidServiceTokenError, ServiceTokenVerifier } from './service-token-verifier.js';

// Sign-in of gateway callers (SEC-01, IDN-2): only allow-listed service
// clients with the gateway audience.

const ISSUER = 'http://localhost:8180/realms/ivu';
const NOW = new Date('2027-01-10T10:00:00.000Z');

async function setup() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const verifier = new ServiceTokenVerifier({
    issuer: ISSUER,
    audience: 'ivu-ai-gateway',
    callerClientIds: ['ivu-ai-gateway-caller'],
    algorithms: ['RS256'],
    clockToleranceSeconds: 10,
    maxTokenAgeSeconds: 300,
    keySet: createLocalJWKSet({ keys: [jwk] }),
    now: () => NOW,
  });
  const sign = (claims: JWTPayload = {}, typ = 'at+jwt') =>
    new SignJWT({ typ: 'Bearer', azp: 'ivu-ai-gateway-caller', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ })
      .setIssuer(ISSUER)
      .setAudience((claims.aud as string | undefined) ?? 'ivu-ai-gateway')
      .setSubject('service-account-1')
      .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 5)
      .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 300)
      .sign(privateKey);
  return { verifier, sign };
}

async function reason(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'accepted',
    (error: unknown) => (error instanceof InvalidServiceTokenError ? error.reason : 'other'),
  );
}

describe('service token verifier (SEC-01)', () => {
  it('accepts an allow-listed caller with the gateway audience', async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign())).resolves.toEqual({
      clientId: 'ivu-ai-gateway-caller',
      subject: 'service-account-1',
    });
  });

  it('refuses a token minted for the API', async () => {
    const { verifier, sign } = await setup();
    expect(await reason(verifier.verify(await sign({ aud: 'ivu-api-service' })))).toBe('invalid');
  });

  it('refuses a client that is not on the allow-list', async () => {
    const { verifier, sign } = await setup();
    expect(await reason(verifier.verify(await sign({ azp: 'ivu-worker' })))).toBe('client');
  });

  it('refuses an ID token and a token without the access type', async () => {
    const { verifier, sign } = await setup();
    expect(await reason(verifier.verify(await sign({}, 'JWT')))).toBe('invalid');
    expect(await reason(verifier.verify(await sign({ typ: 'ID' })))).toBe('type');
  });

  it('refuses an empty or oversized token', async () => {
    const { verifier } = await setup();
    expect(await reason(verifier.verify(''))).toBe('malformed');
    expect(await reason(verifier.verify('x'.repeat(8193)))).toBe('malformed');
  });
});
