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

  describe('staff provisioning (Milestone 1 task 3; never by email, decision log 2026-12-19 Q3)', () => {
    const PERSON = '01900000-0000-7000-8000-0000000000a1';

    it('finds the staff user only by the exact person-id attribute', async () => {
      const { admin: subject, calls } = admin([
        token(),
        Response.json([
          { id: SUBJECT, attributes: { ivu_person_id: [PERSON] } },
          { id: CREDENTIAL, attributes: { ivu_person_id: [`${PERSON}0`] } },
        ]),
      ]);

      expect(await subject.findStaffUser(PERSON)).toBe(SUBJECT);
      const url = new URL(calls[1]!.url);
      expect(`${url.origin}${url.pathname}`).toBe(ADMIN);
      expect(url.searchParams.get('q')).toBe(`ivu_person_id:${PERSON}`);
      expect(url.searchParams.get('exact')).toBe('true');
      expect(url.searchParams.has('email')).toBe(false);
      expect(url.searchParams.has('search')).toBe(false);
    });

    it('refuses to choose between two users holding one person id', async () => {
      const both = [
        { id: SUBJECT, attributes: { ivu_person_id: [PERSON] } },
        { id: CREDENTIAL, attributes: { ivu_person_id: [PERSON] } },
      ];
      const { admin: subject } = admin([token(), Response.json(both)]);

      await expect(subject.findStaffUser(PERSON)).rejects.toMatchObject({ step: 'user' });
    });

    it('creates the user with an unverified email and the person id, reading the id from Location', async () => {
      const { admin: subject, calls } = admin([
        token(),
        new Response(null, {
          status: 201,
          // Keycloak may answer with its front-end host name.
          headers: { location: `http://localhost:8180/admin/realms/ivu/users/${SUBJECT}` },
        }),
      ]);

      const created = await subject.createStaffUser({
        personId: PERSON,
        email: 'example.staff@example.com',
        givenName: 'Example',
        familyName: 'Staff',
      });

      expect(created).toEqual({ subject: SUBJECT });
      expect(calls[1]?.method).toBe('POST');
      expect(calls[1]?.url).toBe(ADMIN);
      expect(JSON.parse(String(calls[1]?.body))).toEqual({
        email: 'example.staff@example.com',
        firstName: 'Example',
        lastName: 'Staff',
        enabled: true,
        emailVerified: false,
        attributes: { ivu_person_id: [PERSON] },
      });
    });

    it('answers email_in_use on 409 and makes no other call (no link to the existing user)', async () => {
      const { admin: subject, calls } = admin([token(), new Response(null, { status: 409 })]);

      const created = await subject.createStaffUser({
        personId: PERSON,
        email: 'taken@example.com',
        givenName: 'Example',
        familyName: 'Staff',
      });

      expect(created).toBe('email_in_use');
      expect(calls).toHaveLength(2);
    });

    it('answers profile_invalid when the realm user profile refuses a value (400, review N1)', async () => {
      const { admin: subject } = admin([token(), new Response(null, { status: 400 })]);

      expect(
        await subject.createStaffUser({
          personId: PERSON,
          email: 'example.staff@example.com',
          givenName: 'Exa<mple',
          familyName: 'Staff',
        }),
      ).toBe('profile_invalid');
    });

    it('lists sessions with their start and ends one session (review B1)', async () => {
      const SESSION = 'f1e2d3c4-0000-4000-8000-00000000e5e5';
      const { admin: subject, calls } = admin([
        token(),
        Response.json([{ id: SESSION, start: 1_797_000_000_000, lastAccess: 1_797_000_100_000 }]),
        token(),
        new Response(null, { status: 404 }),
      ]);

      expect(await subject.listSessions(SUBJECT)).toEqual([
        { id: SESSION, startedAt: new Date(1_797_000_000_000) },
      ]);
      await subject.endSession(SESSION);

      expect(calls[1]?.url).toBe(`${ADMIN}/${SUBJECT}/sessions`);
      expect(calls[3]?.method).toBe('DELETE');
      expect(calls[3]?.url).toBe(
        `http://keycloak.example.com:8080/admin/realms/ivu/sessions/${SESSION}`,
      );
    });

    it('fails instead of guessing when a session has no start', async () => {
      const { admin: subject } = admin([token(), Response.json([{ id: 'abc' }])]);

      await expect(subject.listSessions(SUBJECT)).rejects.toMatchObject({ step: 'response' });
    });

    it('refuses a Location outside the realm users path', async () => {
      const { admin: subject } = admin([
        token(),
        new Response(null, {
          status: 201,
          headers: { location: `http://keycloak.example.com:8080/admin/realms/other/clients/x` },
        }),
      ]);

      await expect(
        subject.createStaffUser({
          personId: PERSON,
          email: 'example.staff@example.com',
          givenName: 'Example',
          familyName: 'Staff',
        }),
      ).rejects.toMatchObject({ step: 'response' });
    });

    it('tells whether a password is set', async () => {
      const { admin: subject } = admin([
        token(),
        Response.json([{ id: CREDENTIAL, type: 'otp' }]),
        token(),
        Response.json([{ id: CREDENTIAL, type: 'password' }]),
      ]);

      expect(await subject.hasPassword(SUBJECT)).toBe(false);
      expect(await subject.hasPassword(SUBJECT)).toBe(true);
    });

    it('emails the setup link with verify email, password and one-time code, for the staff client', async () => {
      const { admin: subject, calls } = admin([token(), noContent()]);

      await subject.sendAccountSetupLink(SUBJECT, 3_600);

      const url = new URL(calls[1]!.url);
      expect(calls[1]?.method).toBe('PUT');
      expect(url.pathname).toBe(`/admin/realms/ivu/users/${SUBJECT}/execute-actions-email`);
      expect(url.searchParams.get('lifespan')).toBe('3600');
      expect(url.searchParams.get('client_id')).toBe('ivu-staff');
      expect(JSON.parse(String(calls[1]?.body))).toEqual([
        'VERIFY_EMAIL',
        'UPDATE_PASSWORD',
        'CONFIGURE_TOTP',
      ]);
    });

    it('refuses a malformed person id before any call', async () => {
      const { admin: subject, calls } = admin([]);

      await expect(subject.findStaffUser('person@example.com')).rejects.toMatchObject({
        step: 'configuration',
      });
      expect(calls).toHaveLength(0);
    });
  });
});
