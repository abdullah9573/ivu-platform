import type { CmsSettings } from '../config/cms-env';
import { PENDING_COOKIE, finishSignIn, startSignIn } from './sign-in';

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

  it('refuses a person without a CMS code and sets no session', async () => {
    const started = await startSignIn(SETTINGS);
    const pending = started.cookies[0]!.split(';')[0]!;
    const state = new URL(started.location!).searchParams.get('state')!;
    // Keycloak refuses the code: no token, no session.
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
});
