import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import type { CmsSettings } from '../config/cms-env';
import { PENDING_COOKIE, finishSignIn, signOut, startSignIn } from './sign-in';

// The /admin-auth routes' work (Milestone 1 task 33).

const SETTINGS: CmsSettings = {
  databaseUrl: 'postgres://example',
  payloadSecret: 'x'.repeat(32),
  sessionSecret: 'test-only-session-secret-000000000000000',
  serverUrl: 'http://localhost:3200',
  keycloakIssuer: 'http://localhost:8180/realms/ivu',
  keycloakClientId: 'ivu-staff',
  apiBaseUrl: 'http://localhost:3000',
};

describe('CMS sign-in (M1-33)', () => {
  it('starts at Keycloak with a pending cookie', async () => {
    const started = await startSignIn(SETTINGS);
    expect(started.status).toBe(302);
    expect(started.location).toContain('/protocol/openid-connect/auth');
    expect(started.cookies[0]).toMatch(new RegExp(`^${PENDING_COOKIE}=.+HttpOnly; SameSite=Lax`));
  });

  it('refuses a callback without its pending cookie or with another state', async () => {
    const started = await startSignIn(SETTINGS);
    const pending = started.cookies[0]!.split(';')[0]!;
    const refused = await finishSignIn(
      SETTINGS,
      new URLSearchParams({ code: 'example', state: 'another-state' }),
      pending,
    );
    expect(refused.status).toBe(403);
    expect(
      (await finishSignIn(SETTINGS, new URLSearchParams({ code: 'x', state: 'y' }), null)).status,
    ).toBe(403);
  });

  it('sets no session when Keycloak refuses the code', async () => {
    const started = await startSignIn(SETTINGS);
    const pending = started.cookies[0]!.split(';')[0]!;
    const state = new URL(started.location!).searchParams.get('state')!;
    const refusing = (() => Promise.resolve(new Response('{}', { status: 400 }))) as typeof fetch;
    const result = await finishSignIn(
      SETTINGS,
      new URLSearchParams({ code: 'example', state }),
      pending,
      refusing,
    );
    expect(result.status).toBe(403);
    expect(
      result.cookies.some((c) => c.startsWith('ivu_cms_session=') && !c.includes('Max-Age=0')),
    ).toBe(false);
  });

  it('refuses a person whose valid token carries no CMS code, and signs in one who has one', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256' }] });
    const token = await new SignJWT({ azp: 'ivu-staff' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt' })
      .setIssuer(SETTINGS.keycloakIssuer)
      .setSubject('019b2a00-0000-7000-8000-0000000003e6')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    const answers = (codes: string[]) =>
      ((url: string | URL | Request) =>
        Promise.resolve(
          String(url).endsWith('/token')
            ? new Response(JSON.stringify({ access_token: token }), { status: 200 })
            : new Response(
                JSON.stringify({
                  personId: '019b2a00-0000-7000-8000-0000000003e6',
                  displayName: null,
                  memberships: [],
                  access: [
                    {
                      tenantId: '019b2a00-0000-7000-8000-0000000003e7',
                      tenantName: 'Example HQ',
                      tenantType: 'hq',
                      appliesTo: 'tenant',
                      object: null,
                      permissions: codes,
                    },
                  ],
                  selfPermissions: [],
                }),
                { status: 200 },
              ),
        )) as typeof fetch;
    const attempt = async (codes: string[]) => {
      const started = await startSignIn(SETTINGS);
      const pending = started.cookies[0]!.split(';')[0]!;
      const state = new URL(started.location!).searchParams.get('state')!;
      return finishSignIn(
        SETTINGS,
        new URLSearchParams({ code: 'example', state }),
        pending,
        answers(codes),
        keys,
      );
    };
    const refused = await attempt(['core.tenant.read']);
    expect(refused.status).toBe(403);
    expect(
      refused.cookies.some((c) => c.startsWith('ivu_cms_session=') && !c.includes('Max-Age=0')),
    ).toBe(false);
    const signedIn = await attempt(['cms.content.edit']);
    expect(signedIn.status).toBe(200);
    expect(signedIn.cookies.some((c) => /^ivu_cms_session=.+SameSite=Strict/.test(c))).toBe(true);
  });

  it('uses host-only __Host- cookies on HTTPS, the session SameSite=Strict', async () => {
    const https = { ...SETTINGS, serverUrl: 'https://cms.example.invalid' };
    const started = await startSignIn(https);
    expect(started.cookies[0]).toMatch(
      /^__Host-ivu_cms_sign_in=.+Path=\/; HttpOnly; SameSite=Lax; .*Secure$/,
    );
    expect(signOut(https).cookies[0]).toMatch(
      /^__Host-ivu_cms_session=; Path=\/; HttpOnly; SameSite=Strict; .*Secure$/,
    );
  });
});
