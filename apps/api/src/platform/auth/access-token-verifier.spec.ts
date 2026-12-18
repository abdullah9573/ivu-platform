import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { base64url, createRemoteJWKSet, errors } from 'jose';
import {
  AccessTokenVerifier,
  AuthUnavailableError,
  InvalidTokenError,
  type InvalidTokenReason,
} from './access-token-verifier.js';
import { TEST_ISSUER, TEST_NOW, TEST_NOW_SECONDS, TokenFactory } from './testing/token-factory.js';

let tokens: TokenFactory;
let verifier: AccessTokenVerifier;

beforeAll(async () => {
  tokens = await TokenFactory.create();
  verifier = buildVerifier();
});

function buildVerifier(
  overrides: Partial<ConstructorParameters<typeof AccessTokenVerifier>[0]> = {},
) {
  return new AccessTokenVerifier({
    issuer: TEST_ISSUER,
    personAudience: 'ivu-api',
    serviceAudience: 'ivu-api-service',
    personClientIds: ['ivu-applicant', 'ivu-staff'],
    serviceClientIds: ['ivu-worker'],
    algorithms: ['RS256'],
    clockToleranceSeconds: 10,
    maxTokenAgeSeconds: 300,
    keySet: tokens.keySet,
    now: () => TEST_NOW,
    ...overrides,
  });
}

async function rejectionOf(token: string): Promise<InvalidTokenReason> {
  try {
    await verifier.verify(token);
  } catch (error) {
    if (error instanceof InvalidTokenError) return error.reason;
    throw error;
  }
  throw new Error('Expected the token to be refused.');
}

describe('AccessTokenVerifier: valid tokens', () => {
  it('accepts a person access token and reads identity claims only', async () => {
    const verified = await verifier.verify(
      await tokens.person({ claims: { acr: 'mfa', amr: ['pwd', 'otp'] } }),
    );

    expect(verified).toEqual({
      kind: 'person',
      issuer: TEST_ISSUER,
      subject: '00000000-0000-4000-8000-00000000a001',
      clientId: 'ivu-applicant',
      sessionId: 'fake-session-1',
      issuedAt: new Date((TEST_NOW_SECONDS - 60) * 1000),
      authenticatedAt: new Date((TEST_NOW_SECONDS - 61) * 1000),
      acr: 'mfa',
      amr: ['pwd', 'otp'],
    });
  });

  it('accepts a service access token without a session', async () => {
    const verified = await verifier.verify(await tokens.service());

    expect(verified).toMatchObject({ kind: 'service', clientId: 'ivu-worker' });
    expect(verified.sessionId).toBeUndefined();
  });

  it('accepts an audience array that holds the person audience', async () => {
    const verified = await verifier.verify(
      await tokens.person({ claims: { aud: ['ivu-api', 'account'] } }),
    );

    expect(verified.kind).toBe('person');
  });

  it('accepts a token that expired within the clock tolerance', async () => {
    const verified = await verifier.verify(
      await tokens.person({ claims: { exp: TEST_NOW_SECONDS - 5 } }),
    );

    expect(verified.kind).toBe('person');
  });
});

describe('AccessTokenVerifier: refused tokens (SEC-01, threat model IDN-2)', () => {
  it.each([
    ['an empty string', ''],
    ['random text', 'not-a-token'],
    ['two segments', 'eyJhbGciOiJSUzI1NiJ9.e30'],
  ])('refuses %s as malformed', async (_label, token) => {
    expect(await rejectionOf(token)).toBe('malformed');
  });

  it('refuses an expired token', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { exp: TEST_NOW_SECONDS - 11 } }))).toBe(
      'expired',
    );
  });

  it('refuses a token that is not valid yet', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { nbf: TEST_NOW_SECONDS + 60 } }))).toBe(
      'claims',
    );
  });

  it('refuses a token older than the 5-minute lifetime, even with a late exp', async () => {
    expect(
      await rejectionOf(
        await tokens.person({
          claims: { iat: TEST_NOW_SECONDS - 600, exp: TEST_NOW_SECONDS + 3600 },
        }),
      ),
    ).toBe('expired');
  });

  it('refuses a token from another issuer', async () => {
    expect(
      await rejectionOf(
        await tokens.person({ claims: { iss: 'http://localhost:8180/realms/other' } }),
      ),
    ).toBe('issuer');
  });

  it('refuses a token for another audience', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { aud: 'account' } }))).toBe('audience');
  });

  it('refuses a token without an audience', async () => {
    expect(await rejectionOf(await tokens.person({ omit: ['aud'] }))).toBe('audience');
  });

  it('refuses a token that names both the person and the service audience', async () => {
    expect(
      await rejectionOf(await tokens.person({ claims: { aud: ['ivu-api', 'ivu-api-service'] } })),
    ).toBe('audience');
  });

  it('refuses a person token issued to an unknown client (azp)', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { azp: 'some-other-client' } }))).toBe(
      'client',
    );
  });

  it('refuses a person-audience token issued to a service client', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { azp: 'ivu-worker' } }))).toBe(
      'client',
    );
  });

  it('refuses a service-audience token issued to a person client', async () => {
    expect(await rejectionOf(await tokens.service({ claims: { azp: 'ivu-staff' } }))).toBe(
      'client',
    );
  });

  it('refuses a token without azp', async () => {
    expect(await rejectionOf(await tokens.person({ omit: ['azp'] }))).toBe('client');
  });

  it('refuses an ID token (header typ JWT, payload typ ID)', async () => {
    expect(await rejectionOf(await tokens.idToken({ claims: { aud: 'ivu-api' } }))).toBe('type');
  });

  it('refuses a token with the at+jwt header but payload typ ID', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { typ: 'ID' } }))).toBe('type');
  });

  it('refuses a token without a typ header', async () => {
    expect(await rejectionOf(await tokens.person({ header: { typ: undefined } }))).toBe('type');
  });

  it('refuses a token signed with an algorithm that is not allowed', async () => {
    const token = await tokens.person({
      alg: 'ES256',
      key: tokens.ecKey,
      header: { kid: 'test-key-ec' },
    });

    expect(await rejectionOf(token)).toBe('algorithm');
  });

  it('refuses an unsigned token (alg none)', async () => {
    const header = base64url.encode(JSON.stringify({ alg: 'none', typ: 'at+jwt' }));
    const payload = base64url.encode(
      JSON.stringify({
        iss: TEST_ISSUER,
        aud: 'ivu-api',
        sub: 'x',
        azp: 'ivu-applicant',
        typ: 'Bearer',
        iat: TEST_NOW_SECONDS,
        exp: TEST_NOW_SECONDS + 60,
      }),
    );

    expect(['algorithm', 'malformed']).toContain(await rejectionOf(`${header}.${payload}.`));
  });

  it('refuses a token signed by another key under the published kid', async () => {
    expect(await rejectionOf(await tokens.person({ key: tokens.impostorKey }))).toBe('signature');
  });

  it('refuses a token whose payload was changed after signing', async () => {
    const [header, , signature] = (await tokens.person()).split('.');
    const forged = base64url.encode(
      JSON.stringify({ iss: TEST_ISSUER, aud: 'ivu-api', sub: 'someone-else', azp: 'ivu-staff' }),
    );

    expect(await rejectionOf(`${header}.${forged}.${signature}`)).toBe('signature');
  });

  it('refuses a token signed with an unknown key ID', async () => {
    expect(await rejectionOf(await tokens.person({ header: { kid: 'unknown-kid' } }))).toBe('key');
  });

  it.each(['sub', 'exp', 'iat'])('refuses a token without %s', async (claim) => {
    expect(await rejectionOf(await tokens.person({ omit: [claim] }))).toBe('claims');
  });

  it('refuses a person token without a session ID (sid)', async () => {
    expect(await rejectionOf(await tokens.person({ omit: ['sid'] }))).toBe('claims');
  });

  it('refuses a token whose amr is not a list of strings', async () => {
    expect(await rejectionOf(await tokens.person({ claims: { amr: 'otp' } }))).toBe('claims');
  });
});

describe('AccessTokenVerifier: key set unavailable (503, never 401 or a pass)', () => {
  it('reports an unavailable key set separately, not as a bad token', async () => {
    const offline = buildVerifier({
      keySet: () => Promise.reject(new Error('connect ECONNREFUSED')),
    });

    await expect(offline.verify(await tokens.person())).rejects.toBeInstanceOf(
      AuthUnavailableError,
    );
  });

  it.each([
    [
      'a non-200 answer',
      new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response'),
    ],
    ['an invalid key set', new errors.JWKSInvalid('JSON Web Key Set malformed')],
    ['a timeout', new errors.JWKSTimeout()],
  ])('treats %s from the key set as unavailable', async (_label, failure) => {
    const failing = buildVerifier({ keySet: () => Promise.reject(failure) });

    await expect(failing.verify(await tokens.person())).rejects.toBeInstanceOf(
      AuthUnavailableError,
    );
  });

  describe('with a real remote key set', () => {
    let server: Server;
    let answer: { status: number; body: string };
    let url: URL;

    beforeAll(async () => {
      server = createServer((_request, response) => {
        response.writeHead(answer.status, { 'content-type': 'application/json' });
        response.end(answer.body);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`);
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it.each([
      ['HTTP 500', { status: 500, body: '{"error":"boom"}' }],
      ['a body that is not JSON', { status: 200, body: '<html>maintenance</html>' }],
      ['JSON that is not a key set', { status: 200, body: '{"keys":"nope"}' }],
    ])('answers unavailable when the key set endpoint returns %s', async (_label, reply) => {
      answer = reply;
      const remote = buildVerifier({ keySet: createRemoteJWKSet(url) });

      await expect(remote.verify(await tokens.person())).rejects.toBeInstanceOf(
        AuthUnavailableError,
      );
    });
  });
});
