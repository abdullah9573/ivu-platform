import { IdentityProviderError } from './identity-provider-sessions.js';
import { KeycloakIdentityAdmin } from './keycloak-identity-admin.js';

// The Keycloak admin calls of the identity jobs, up to the HTTP boundary
// (Keycloak 26 admin REST API; the local stack has no mail server, so the
// enrolment link is checked as the exact request Keycloak receives).

const JWKS = 'http://keycloak.example.com:8080/realms/ivu/protocol/openid-connect/certs';
const ADMIN = 'http://keycloak.example.com:8080/admin/realms/ivu/users';
const SUBJECT = '00000000-0000-4000-8000-00000000e001';
const CREDENTIAL = '00000000-0000-4000-8000-00000000e0c1';
const ROLE_ID = '00000000-0000-4000-8000-00000000e0a1';

interface Call {
  readonly method: string | undefined;
  readonly url: string;
  readonly body: unknown;
}

function admin(responses: Response[]): { admin: KeycloakIdentityAdmin; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method, url: String(url), body: init?.body });
    const next = responses.shift();
    return next === undefined
      ? Promise.reject(new Error('unexpected call'))
      : Promise.resolve(next);
  }) as typeof globalThis.fetch;
  return {
    admin: new KeycloakIdentityAdmin({
      jwksUri: JWKS,
      clientId: 'ivu-api-identity-admin',
      clientSecret: 'fake-client-secret-not-real',
      fetch,
    }),
    calls,
  };
}

const token = (): Response => Response.json({ access_token: 'fake-admin-token' });
const noContent = (): Response => new Response(null, { status: 204 });

describe('Keycloak identity admin (identity jobs only)', () => {
  it('adds a login-policy role from the available realm roles', async () => {
    const { admin: subject, calls } = admin([
      token(),
      Response.json([{ id: 'x', name: 'default-roles-ivu' }]),
      Response.json([{ id: ROLE_ID, name: 'ivu-mfa-required' }]),
      noContent(),
    ]);

    await subject.addLoginPolicyRole(SUBJECT, 'ivu-mfa-required');

    expect(calls.slice(1).map((call) => [call.method, call.url])).toEqual([
      ['GET', `${ADMIN}/${SUBJECT}/role-mappings/realm`],
      ['GET', `${ADMIN}/${SUBJECT}/role-mappings/realm/available`],
      ['POST', `${ADMIN}/${SUBJECT}/role-mappings/realm`],
    ]);
    expect(JSON.parse(String(calls[3]?.body))).toEqual([{ id: ROLE_ID, name: 'ivu-mfa-required' }]);
  });

  it('does nothing when the user already has the role (retry-safe)', async () => {
    const { admin: subject, calls } = admin([
      token(),
      Response.json([{ id: ROLE_ID, name: 'ivu-mfa-required' }]),
    ]);

    await subject.addLoginPolicyRole(SUBJECT, 'ivu-mfa-required');

    expect(calls).toHaveLength(2);
  });

  it('removes a mapped login-policy role', async () => {
    const { admin: subject, calls } = admin([
      token(),
      Response.json([{ id: ROLE_ID, name: 'ivu-mfa-phishing-resistant' }]),
      noContent(),
    ]);

    await subject.removeLoginPolicyRole(SUBJECT, 'ivu-mfa-phishing-resistant');

    expect(calls[2]).toMatchObject({
      method: 'DELETE',
      url: `${ADMIN}/${SUBJECT}/role-mappings/realm`,
    });
  });

  it('lists only second factors, never the password', async () => {
    const { admin: subject } = admin([
      token(),
      Response.json([
        { id: 'p', type: 'password' },
        { id: CREDENTIAL, type: 'otp' },
        { id: 'w', type: 'webauthn' },
      ]),
    ]);

    expect(await subject.listSecondFactors(SUBJECT)).toEqual([
      { id: CREDENTIAL, type: 'otp' },
      { id: 'w', type: 'webauthn' },
    ]);
  });

  it('deletes a credential and treats an already deleted one as done', async () => {
    const { admin: subject, calls } = admin([token(), new Response(null, { status: 404 })]);

    await subject.deleteCredential(SUBJECT, CREDENTIAL);

    expect(calls[1]).toMatchObject({
      method: 'DELETE',
      url: `${ADMIN}/${SUBJECT}/credentials/${CREDENTIAL}`,
    });
  });

  it('sends the admin enrolment link: one action, valid one hour, for the staff client', async () => {
    const { admin: subject, calls } = admin([token(), noContent()]);

    await subject.sendEnrolmentLink(SUBJECT, 'CONFIGURE_TOTP', 3_600);

    expect(calls[1]).toMatchObject({
      method: 'PUT',
      url: `${ADMIN}/${SUBJECT}/execute-actions-email?lifespan=3600&client_id=ivu-staff`,
    });
    expect(JSON.parse(String(calls[1]?.body))).toEqual(['CONFIGURE_TOTP']);
  });

  it('disables the user on offboarding (N3)', async () => {
    const { admin: subject, calls } = admin([token(), noContent()]);

    await subject.disableUser(SUBJECT);

    expect(calls[1]).toMatchObject({ method: 'PUT', url: `${ADMIN}/${SUBJECT}` });
    expect(JSON.parse(String(calls[1]?.body))).toEqual({ enabled: false });
  });

  it('fails when Keycloak cannot send the email (no mail server locally)', async () => {
    const { admin: subject } = admin([
      token(),
      new Response('{"errorMessage":"x"}', { status: 500 }),
    ]);

    await expect(
      subject.sendEnrolmentLink(SUBJECT, 'webauthn-register', 3_600),
    ).rejects.toMatchObject({
      step: 'enrolment',
      status: 500,
    });
  });

  it.each([
    ['a subject that is not a UUID', () => admin([]).admin.listSecondFactors('../../clients')],
    ['a credential id that is not a UUID', () => admin([]).admin.deleteCredential(SUBJECT, '../x')],
    [
      'a link that lives longer than an hour',
      () => admin([]).admin.sendEnrolmentLink(SUBJECT, 'CONFIGURE_TOTP', 7_200),
    ],
  ])('refuses %s before any call', async (_name, run) => {
    await expect(run()).rejects.toBeInstanceOf(IdentityProviderError);
  });
});
