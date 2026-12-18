import {
  IdentityProviderError,
  KeycloakIdentityProviderSessions,
} from './identity-provider-sessions.js';

const JWKS = 'http://keycloak.example.com:8080/realms/ivu/protocol/openid-connect/certs';
const SUBJECT = '00000000-0000-4000-8000-00000000a001';
const FAKE_SECRET = 'fake-client-secret-not-real';

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(responses: Response[]): { fetch: typeof globalThis.fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    return next === undefined
      ? Promise.reject(new Error('unexpected call'))
      : Promise.resolve(next);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function sessions(
  fetch: typeof globalThis.fetch,
  overrides: { clientSecret?: string | undefined } = {},
) {
  return new KeycloakIdentityProviderSessions({
    jwksUri: JWKS,
    clientId: 'ivu-api-identity-admin',
    clientSecret: FAKE_SECRET,
    fetch,
    ...overrides,
  });
}

describe("ending a person's Keycloak sessions on offboarding (SEC-01, OPS-05)", () => {
  it('gets an admin token with client credentials, then logs the user out', async () => {
    const { fetch, calls } = fakeFetch([
      Response.json({ access_token: 'fake-admin-token' }),
      new Response(null, { status: 204 }),
    ]);

    await sessions(fetch).endAllSessions(SUBJECT);

    expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
      ['POST', 'http://keycloak.example.com:8080/realms/ivu/protocol/openid-connect/token'],
      ['POST', `http://keycloak.example.com:8080/admin/realms/ivu/users/${SUBJECT}/logout`],
    ]);
    expect(calls[0]?.init?.body).toBe('grant_type=client_credentials');
    expect((calls[1]?.init?.headers as Record<string, string>).authorization).toBe(
      'Bearer fake-admin-token',
    );
  });

  it('refuses a subject that is not a UUID, before any call', async () => {
    const { fetch, calls } = fakeFetch([]);

    await expect(sessions(fetch).endAllSessions('../../roles')).rejects.toBeInstanceOf(
      IdentityProviderError,
    );
    expect(calls).toHaveLength(0);
  });

  it('fails clearly when no client secret is configured', async () => {
    const { fetch, calls } = fakeFetch([]);

    await expect(
      sessions(fetch, { clientSecret: undefined }).endAllSessions(SUBJECT),
    ).rejects.toMatchObject({
      step: 'configuration',
    });
    expect(calls).toHaveLength(0);
  });

  it('fails when the token request is refused, without echoing the secret', async () => {
    const { fetch } = fakeFetch([new Response('{"error":"unauthorized_client"}', { status: 401 })]);

    const error = await sessions(fetch)
      .endAllSessions(SUBJECT)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ step: 'token', status: 401 });
    expect(String(error)).not.toContain(FAKE_SECRET);
  });

  it('fails when Keycloak does not confirm the logout', async () => {
    const { fetch } = fakeFetch([
      Response.json({ access_token: 'fake-admin-token' }),
      new Response(null, { status: 403 }),
    ]);

    await expect(sessions(fetch).endAllSessions(SUBJECT)).rejects.toMatchObject({
      step: 'logout',
      status: 403,
    });
  });

  it('refuses a key set URL that is not a Keycloak realm URL', () => {
    expect(
      () =>
        new KeycloakIdentityProviderSessions({
          jwksUri: 'http://keycloak.example.com/certs',
          clientId: 'ivu-api-identity-admin',
          clientSecret: FAKE_SECRET,
        }),
    ).toThrow(IdentityProviderError);
  });
});
