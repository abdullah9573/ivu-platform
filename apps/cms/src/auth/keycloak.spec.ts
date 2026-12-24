import { createHash } from 'node:crypto';
import type { CmsSettings } from '../config/cms-env';
import { authorizationUrl, cmsPermissionsOf, newAuthorizationRequest } from './keycloak';

// The Keycloak sign-in helpers (Milestone 1 task 33).

const SETTINGS: CmsSettings = {
  databaseUrl: 'postgres://example',
  payloadSecret: 'x'.repeat(32),
  sessionSecret: 'y'.repeat(32),
  serverUrl: 'http://localhost:3200',
  keycloakIssuer: 'http://localhost:8180/realms/ivu',
  keycloakClientId: 'ivu-staff',
  apiBaseUrl: 'http://localhost:3000',
};

function me(access: unknown[]): typeof fetch {
  return (() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          personId: '019b2a00-0000-7000-8000-0000000003e4',
          displayName: null,
          memberships: [],
          access,
          selfPermissions: [],
        }),
        { status: 200 },
      ),
    )) as typeof fetch;
}

const entry = (tenantType: string, permissions: string[]) => ({
  tenantId: '019b2a00-0000-7000-8000-0000000003e5',
  tenantName: 'Example tenant',
  tenantType,
  appliesTo: 'tenant',
  object: null,
  permissions,
});

describe('Keycloak sign-in (M1-33)', () => {
  it('asks for the code with PKCE S256 and a state', () => {
    const request = newAuthorizationRequest();
    expect(request.challenge).toBe(
      createHash('sha256').update(request.verifier).digest('base64url'),
    );
    const url = new URL(authorizationUrl(SETTINGS, request));
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(request.state);
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3200/admin-auth/callback');
  });

  it('takes only the CMS codes held on HQ (only HQ publishes)', async () => {
    const codes = await cmsPermissionsOf(
      SETTINGS,
      'token',
      me([
        entry('hq', ['cms.content.publish', 'core.tenant.read']),
        entry('franchise', ['cms.content.edit']),
      ]),
    );
    expect(codes).toEqual(['cms.content.publish']);
    expect(
      await cmsPermissionsOf(SETTINGS, 'token', me([entry('franchise', ['cms.content.edit'])])),
    ).toEqual([]);
  });
});
