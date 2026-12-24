import { sameOriginRequest } from './request-origin';

// The session cookie's origin check (Milestone 1 task 33, commit review).

const OWN = ['http://localhost:3200'];

describe('sameOriginRequest (M1-33)', () => {
  it('accepts the CMS origin and refuses another', () => {
    expect(sameOriginRequest(new Headers({ origin: 'http://localhost:3200' }), 'POST', OWN)).toBe(
      true,
    );
    expect(sameOriginRequest(new Headers({ origin: 'https://example.invalid' }), 'POST', OWN)).toBe(
      false,
    );
  });

  it('accepts same-origin and typed requests without an Origin header', () => {
    expect(sameOriginRequest(new Headers({ 'sec-fetch-site': 'same-origin' }), 'PATCH', OWN)).toBe(
      true,
    );
    expect(sameOriginRequest(new Headers({ 'sec-fetch-site': 'none' }), 'GET', OWN)).toBe(true);
  });

  it('allows only a cross-site top-level GET navigation', () => {
    const navigate = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };
    expect(sameOriginRequest(new Headers(navigate), 'GET', OWN)).toBe(true);
    expect(sameOriginRequest(new Headers(navigate), 'POST', OWN)).toBe(false);
    expect(
      sameOriginRequest(
        new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }),
        'GET',
        OWN,
      ),
    ).toBe(false);
  });

  it('refuses a request with neither header', () => {
    expect(sameOriginRequest(new Headers(), 'POST', OWN)).toBe(false);
  });
});
