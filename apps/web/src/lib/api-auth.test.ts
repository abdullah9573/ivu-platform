import { ApiError } from './errors';
import { configureApiAuth, liveApi as api, parseStepUpChallenge, tenantPath } from './api';

describe('the RFC 9470 step-up challenge', () => {
  it('reads the level and age the API asks for', () => {
    expect(
      parseStepUpChallenge(
        'Bearer realm="ivu", error="insufficient_user_authentication", ' +
          'error_description="A stronger or more recent sign-in is required", ' +
          'acr_values="mfa", max_age=300',
      ),
    ).toEqual({ acrValues: 'mfa', maxAge: 300 });
    expect(
      parseStepUpChallenge('Bearer error="insufficient_user_authentication", acr_values="mfa"'),
    ).toEqual({ acrValues: 'mfa' });
  });

  it('ignores any other challenge', () => {
    expect(parseStepUpChallenge('Bearer realm="ivu", error="invalid_token"')).toBeUndefined();
    expect(parseStepUpChallenge(null)).toBeUndefined();
    expect(parseStepUpChallenge('Basic realm="x"')).toBeUndefined();
  });

  it('refuses a level that is not a plain word', () => {
    expect(
      parseStepUpChallenge('Bearer error="insufficient_user_authentication", acr_values="a&b=c"'),
    ).toBeUndefined();
  });
});

describe('the chosen tenant (Decisions 17)', () => {
  it('goes in the path, encoded, never in a header', () => {
    expect(tenantPath('00000000-0000-4000-8000-0000000000b1', '/memberships')).toBe(
      '/tenants/00000000-0000-4000-8000-0000000000b1/memberships',
    );
    expect(() => tenantPath('', '/memberships')).toThrow(ApiError);
    expect(() => tenantPath('../x', '/memberships')).toThrow(ApiError);
  });
});

describe('calls to the API (live mode)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the access token as a bearer header and the tenant in the path', async () => {
    const fetchMock = vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    configureApiAuth({
      accessToken: async () => 'FAKE-ACCESS-1',
      onStepUp: () => undefined,
      onSignedOut: () => undefined,
    });
    await api.tenantRecord('00000000-0000-4000-8000-0000000000a1');
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/\/v1\/tenants\/00000000-0000-4000-8000-0000000000a1$/);
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer FAKE-ACCESS-1');
    expect([...headers.keys()].some((k) => /tenant/i.test(k))).toBe(false);
    expect(init?.credentials).toBe('omit');
  });

  it('sends a person own lists without a tenant, and other lists under the tenant', async () => {
    const fetchMock = vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    configureApiAuth({
      accessToken: async () => 'FAKE-ACCESS-1',
      onStepUp: () => undefined,
      onSignedOut: () => undefined,
    });
    const student = { personId: 'p-student', displayName: 'Example Student', permissions: [] };
    await api.rows('me/tickets', student);
    await api.rows('franchise/leads', { ...student, tenantId: 't-franchise' });
    await api.franchiseDashboard({ ...student, tenantId: 't-franchise' });
    await api.options('me/course-codes', '');
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toMatch(/\/v1\/me\/tickets$/);
    expect(urls[1]).toMatch(/\/v1\/tenants\/t-franchise\/franchise\/leads$/);
    // Task 34 names the dashboard route; it keeps its shape.
    expect(urls[2]).toMatch(/\/v1\/franchises\/t-franchise\/dashboard$/);
    expect(urls[3]).toMatch(/\/v1\/me\/course-codes$/);
  });

  it('asks for a step-up when the API answers with the challenge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{}', {
            status: 401,
            headers: {
              'WWW-Authenticate':
                'Bearer realm="ivu", error="insufficient_user_authentication", acr_values="mfa", max_age=300',
            },
          }),
      ),
    );
    const onStepUp = vi.fn();
    const onSignedOut = vi.fn();
    configureApiAuth({ accessToken: async () => 'FAKE-ACCESS-1', onStepUp, onSignedOut });
    await expect(api.tenantRecord('00000000-0000-4000-8000-0000000000a1')).rejects.toThrow(
      ApiError,
    );
    expect(onStepUp).toHaveBeenCalledWith({ acrValues: 'mfa', maxAge: 300 });
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it('signs the person out on any other 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    const onStepUp = vi.fn();
    const onSignedOut = vi.fn();
    configureApiAuth({ accessToken: async () => 'FAKE-ACCESS-1', onStepUp, onSignedOut });
    await expect(api.tenantRecord('00000000-0000-4000-8000-0000000000a1')).rejects.toThrow(
      ApiError,
    );
    expect(onSignedOut).toHaveBeenCalled();
    expect(onStepUp).not.toHaveBeenCalled();
  });
});
