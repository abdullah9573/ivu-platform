import {
  clientOfCallback,
  configuredAuthority,
  createOidcSession,
  safeReturnTo,
  type OidcDeps,
} from './oidc';

const ISSUER = 'http://keycloak.example.com/realms/ivu';
const ORIGIN = 'http://localhost:3100';
const METADATA = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
  token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
  end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
  revocation_endpoint: `${ISSUER}/protocol/openid-connect/revoke`,
};

// Clearly fake token values: the tests look for them everywhere they must never be.
const SECRETS = ['FAKE-ACCESS-1', 'FAKE-REFRESH-1', 'FAKE-ACCESS-2', 'FAKE-REFRESH-2'];

const b64url = (value: object) =>
  btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const idToken = (nonce: string) =>
  `${b64url({ alg: 'none' })}.${b64url({ sub: 'example-subject', nonce, iss: ISSUER })}.sig`;

interface Harness {
  deps: OidcDeps;
  navigated: string[];
  posted: { action: string; fields: Record<string, string> }[];
  requests: { url: string; body: string }[];
  clock: { now: number };
}

function harness(tokens: Record<string, unknown>[]): Harness {
  const navigated: string[] = [];
  const posted: Harness['posted'] = [];
  const requests: Harness['requests'] = [];
  const clock = { now: 1_900_000_000 };
  let nonce = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = String(init?.body ?? '');
      requests.push({ url, body });
      if (url === METADATA.token_endpoint) {
        const next = tokens.shift() ?? {};
        return new Response(JSON.stringify({ ...next, id_token: idToken(nonce) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('', { status: 200 });
    }),
  );
  const deps: OidcDeps = {
    authority: ISSUER,
    origin: ORIGIN,
    metadata: METADATA,
    navigate: (url) => {
      navigated.push(url);
      nonce = new URL(url).searchParams.get('nonce') ?? '';
    },
    postForm: (action, fields) => posted.push({ action, fields }),
    now: () => clock.now,
    stateStorage: window.sessionStorage,
  };
  return { deps, navigated, posted, requests, clock };
}

/** The callback URL Keycloak would send the browser to. */
const callbackFor = (authorizeUrl: string, kind = 'staff') => {
  const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
  return `${ORIGIN}/${kind}/auth/callback#code=fake-code&state=${state}`;
};

describe('Keycloak sign-in in the browser (task 37)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts the authorization code flow with PKCE S256 and the answer in the fragment', async () => {
    const h = harness([]);
    const session = createOidcSession(h.deps);
    void session.signIn('staff', { returnTo: '/staff/release' });
    await vi.waitFor(() => expect(h.navigated).toHaveLength(1));
    const url = new URL(h.navigated[0] ?? '');
    expect(url.origin + url.pathname).toBe(METADATA.authorization_endpoint);
    expect(url.searchParams.get('client_id')).toBe('ivu-staff');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('response_mode')).toBe('fragment');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
    expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/staff/auth/callback`);
  });

  it('SEC-01: keeps tokens out of storage, cookies, URLs and logs through sign-in, refresh and sign-out', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    const h = harness([
      { access_token: 'FAKE-ACCESS-1', refresh_token: 'FAKE-REFRESH-1', expires_in: 300 },
      { access_token: 'FAKE-ACCESS-2', refresh_token: 'FAKE-REFRESH-2', expires_in: 300 },
    ]);
    const session = createOidcSession(h.deps);
    void session.signIn('staff', { returnTo: '/staff' });
    await vi.waitFor(() => expect(h.navigated).toHaveLength(1));

    const back = await session.completeSignIn('staff', callbackFor(h.navigated[0] ?? ''));
    expect(back).toBe('/staff');
    expect(await session.accessToken()).toBe('FAKE-ACCESS-1');

    // Refresh rotation: near the end of the token, the new refresh token replaces the old one.
    h.clock.now += 290;
    expect(await session.accessToken()).toBe('FAKE-ACCESS-2');
    const refreshBody = h.requests.find((r) => r.body.includes('grant_type=refresh_token'));
    expect(refreshBody?.body).toContain('refresh_token=FAKE-REFRESH-1');

    await session.signOut();
    // The last refresh token is revoked and the session ended by a POST, not a URL.
    expect(
      h.requests.some(
        (r) => r.url === METADATA.revocation_endpoint && r.body.includes('FAKE-REFRESH-2'),
      ),
    ).toBe(true);
    expect(h.posted).toEqual([
      {
        action: METADATA.end_session_endpoint,
        fields: expect.objectContaining({
          client_id: 'ivu-staff',
          post_logout_redirect_uri: `${ORIGIN}/staff/auth/signed-out`,
        }),
      },
    ]);
    expect(await session.accessToken()).toBeUndefined();

    const everywhere = [
      JSON.stringify({ ...sessionStorage }),
      JSON.stringify({ ...localStorage }),
      document.cookie,
      window.location.href,
      ...h.navigated,
      ...h.posted.map((p) => p.action),
      ...logs.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call))),
    ].join('\n');
    for (const secret of SECRETS) expect(everywhere).not.toContain(secret);
    // The sign-in request waited in sessionStorage only across the redirect.
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('ivu-oidc.'))).toEqual([]);
  });

  it('RFC 9470: a step-up signs in again with the requested level and age', async () => {
    const h = harness([
      { access_token: 'FAKE-ACCESS-1', refresh_token: 'FAKE-REFRESH-1', expires_in: 300 },
    ]);
    const session = createOidcSession(h.deps);
    void session.signIn('staff', { returnTo: '/hq' });
    await vi.waitFor(() => expect(h.navigated).toHaveLength(1));
    await session.completeSignIn('staff', callbackFor(h.navigated[0] ?? ''));

    void session.stepUp({ acrValues: 'mfa', maxAge: 300 }, '/hq/applications');
    await vi.waitFor(() => expect(h.navigated).toHaveLength(2));
    const url = new URL(h.navigated[1] ?? '');
    expect(url.searchParams.get('client_id')).toBe('ivu-staff');
    expect(url.searchParams.get('acr_values')).toBe('mfa');
    expect(url.searchParams.get('max_age')).toBe('300');
  });

  it('signs out when the refresh token is refused', async () => {
    const h = harness([
      { access_token: 'FAKE-ACCESS-1', refresh_token: 'FAKE-REFRESH-1', expires_in: 300 },
    ]);
    const session = createOidcSession(h.deps);
    void session.signIn('applicant', { returnTo: '/app' });
    await vi.waitFor(() => expect(h.navigated).toHaveLength(1));
    await session.completeSignIn('applicant', callbackFor(h.navigated[0] ?? '', 'applicant'));
    expect(session.signedInWith()).toBe('applicant');

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    h.clock.now += 290;
    expect(await session.accessToken()).toBeUndefined();
    expect(session.signedInWith()).toBeUndefined();
  });

  it('refuses a callback whose state it did not send', async () => {
    const h = harness([]);
    const session = createOidcSession(h.deps);
    await expect(
      session.completeSignIn('staff', `${ORIGIN}/staff/auth/callback#code=x&state=forged`),
    ).rejects.toThrow();
    expect(await session.accessToken()).toBeUndefined();
  });

  it('returns only to a page of the app', () => {
    expect(safeReturnTo('/staff/release')).toBe('/staff/release');
    expect(safeReturnTo('//evil.example')).toBe('/');
    expect(safeReturnTo('https://evil.example')).toBe('/');
    expect(safeReturnTo(undefined)).toBe('/');
  });

  it('accepts Keycloak only over https, or http on this machine', () => {
    expect(configuredAuthority('https://id.example.com/realms/ivu')).toBe(
      'https://id.example.com/realms/ivu',
    );
    expect(configuredAuthority('http://localhost:8180/realms/ivu')).toBe(
      'http://localhost:8180/realms/ivu',
    );
    expect(configuredAuthority('http://id.example.com/realms/ivu')).toBeUndefined();
    expect(configuredAuthority('https://id.example.com/other')).toBeUndefined();
    expect(configuredAuthority('')).toBeUndefined();
  });

  it('revokes the refresh token when the tokens are dropped without signing out', async () => {
    const h = harness([
      { access_token: 'FAKE-ACCESS-1', refresh_token: 'FAKE-REFRESH-1', expires_in: 300 },
    ]);
    const session = createOidcSession(h.deps);
    void session.signIn('staff', { returnTo: '/staff' });
    await vi.waitFor(() => expect(h.navigated).toHaveLength(1));
    await session.completeSignIn('staff', callbackFor(h.navigated[0] ?? ''));
    session.forget();
    expect(await session.accessToken()).toBeUndefined();
    await vi.waitFor(() =>
      expect(
        h.requests.some(
          (r) => r.url === METADATA.revocation_endpoint && r.body.includes('FAKE-REFRESH-1'),
        ),
      ).toBe(true),
    );
  });

  it('knows the two callback pages of the realm', () => {
    expect(clientOfCallback('/staff/auth/callback')).toBe('staff');
    expect(clientOfCallback('/applicant/auth/callback')).toBe('applicant');
    expect(clientOfCallback('/hq/auth/callback')).toBeUndefined();
  });
});
