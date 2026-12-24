import { readCmsSettings } from './cms-env';

// The CMS settings (Milestone 1 task 33): a missing or short value stops it.

const ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  CMS_DATABASE_URL: 'postgres://example',
  CMS_PAYLOAD_SECRET: 'x'.repeat(32),
  CMS_SESSION_SECRET: 'y'.repeat(32),
  CMS_SERVER_URL: 'http://localhost:3200/',
  CMS_KEYCLOAK_ISSUER: 'http://localhost:8180/realms/ivu',
  CMS_KEYCLOAK_CLIENT_ID: 'ivu-staff',
  CMS_API_BASE_URL: 'http://localhost:3000',
};

describe('CMS settings (M1-33)', () => {
  it('reads every value and trims the trailing slash', () => {
    expect(readCmsSettings(ENV).serverUrl).toBe('http://localhost:3200');
  });

  it('refuses a missing or short secret', () => {
    expect(() => readCmsSettings({ ...ENV, CMS_SESSION_SECRET: 'short' })).toThrow(
      'CMS_SESSION_SECRET',
    );
    expect(() => readCmsSettings({ ...ENV, CMS_DATABASE_URL: undefined })).toThrow(
      'CMS_DATABASE_URL',
    );
  });

  it('uses placeholders only while Next builds, never for a server', () => {
    expect(
      readCmsSettings({ NODE_ENV: 'production', NEXT_PHASE: 'phase-production-build' }),
    ).toMatchObject({
      databaseUrl: 'postgres://build-only.invalid/cms',
    });
    expect(() =>
      readCmsSettings({ NODE_ENV: 'production', NEXT_PHASE: 'phase-production-server' }),
    ).toThrow('cms.config_invalid');
  });
});
