import { configureApiAuth, liveApi } from './api';
import { ApiError, readProblem } from './errors';

describe('RFC 9457 problems (task 40)', () => {
  it('keeps only the fixed code and the field paths, never free text', () => {
    expect(
      readProblem({
        type: 'about:blank',
        title: 'Unprocessable Content',
        status: 422,
        code: 'admissions.application_incomplete',
        correlationId: 'c-1',
        errors: [
          { path: 'formAnswers.birthDate', code: 'required' },
          { path: '<script>', code: 'required' },
          { path: 'consent', code: 'Not A Code' },
        ],
      }),
    ).toEqual({
      code: 'admissions.application_incomplete',
      fields: [{ path: 'formAnswers.birthDate', code: 'required' }],
    });
    expect(readProblem({ code: 'DROP TABLE' })).toEqual({ code: undefined, fields: [] });
    expect(readProblem('oops')).toEqual({ fields: [] });
  });

  it('puts the problem code on the error a screen receives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: 'admissions.country_not_approved', errors: [] }), {
            status: 422,
            headers: { 'Content-Type': 'application/problem+json' },
          }),
      ),
    );
    configureApiAuth({
      accessToken: async () => 'token',
      onStepUp: () => undefined,
      onSignedOut: () => undefined,
    });
    const error = await liveApi.submitApplication('a-1', 'key').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, code: 'admissions.country_not_approved' });
    vi.unstubAllGlobals();
  });

  it('sends the registration names without an idempotency key or an email (IDN-3)', async () => {
    const fetchMock = vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response('{"personId":"p"}', { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await liveApi.register({ givenName: 'Example', familyName: 'Applicant' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/v1\/registrations$/);
    expect(JSON.parse(String(init?.body))).toEqual({
      givenName: 'Example',
      familyName: 'Applicant',
    });
    expect(new Headers(init?.headers).has('Idempotency-Key')).toBe(false);
    vi.unstubAllGlobals();
  });
});
