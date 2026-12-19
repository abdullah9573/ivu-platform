import {
  BACKCHANNEL_LOGOUT_EVENT,
  InvalidLogoutTokenError,
  LogoutTokenVerifier,
} from './backchannel-logout.js';
import { TEST_ISSUER, TEST_NOW, TEST_NOW_SECONDS, TokenFactory } from './testing/token-factory.js';

// Keycloak back-channel logout tokens (OpenID Connect Back-Channel Logout
// 1.0; threat model IDN-4): only a signed logout token for one of our web
// clients feeds the session denylist.

const SUBJECT = '00000000-0000-4000-8000-00000000f001';

describe('logout token verifier (IDN-4)', () => {
  let tokens: TokenFactory;
  let verifier: LogoutTokenVerifier;

  function logoutToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
    return tokens.person({
      header: { typ: 'logout+jwt', ...header },
      claims: {
        aud: 'ivu-staff',
        typ: 'Logout',
        iat: TEST_NOW_SECONDS - 5,
        exp: TEST_NOW_SECONDS + 115,
        sub: SUBJECT,
        sid: 'fake-session-logout',
        events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
        ...claims,
      },
    });
  }

  beforeAll(async () => {
    tokens = await TokenFactory.create();
    verifier = new LogoutTokenVerifier({
      issuer: TEST_ISSUER,
      clientIds: ['ivu-applicant', 'ivu-staff'],
      algorithms: ['RS256'],
      clockToleranceSeconds: 10,
      keySet: tokens.keySet,
      now: () => TEST_NOW,
    });
  });

  it('accepts a Keycloak logout token and returns the session and subject', async () => {
    expect(await verifier.verify(await logoutToken())).toEqual({
      issuer: TEST_ISSUER,
      subject: SUBJECT,
      sessionId: 'fake-session-logout',
      issuedAt: new Date((TEST_NOW_SECONDS - 5) * 1000),
    });
  });

  it.each([
    ['an access token (header typ at+jwt)', () => logoutToken({}, { typ: 'at+jwt' })],
    ['no back-channel logout event', () => logoutToken({ events: {} })],
    ['a nonce (an ID token shape)', () => logoutToken({ nonce: 'fake-nonce' })],
    ['neither sid nor sub', () => logoutToken({ sid: undefined, sub: undefined })],
    ['an audience that is not a web client', () => logoutToken({ aud: 'ivu-api' })],
    [
      'an old token',
      () => logoutToken({ iat: TEST_NOW_SECONDS - 600, exp: TEST_NOW_SECONDS - 480 }),
    ],
    [
      'a token signed with another key',
      () =>
        tokens.person({
          key: tokens.impostorKey,
          header: { typ: 'logout+jwt' },
          claims: { aud: 'ivu-staff', events: { [BACKCHANNEL_LOGOUT_EVENT]: {} } },
        }),
    ],
  ])('refuses %s', async (_name, make) => {
    await expect(verifier.verify(await make())).rejects.toBeInstanceOf(InvalidLogoutTokenError);
  });
});
