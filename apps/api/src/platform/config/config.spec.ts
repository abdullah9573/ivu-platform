import { assertFixturesAllowed, RefdataFixturesRefusedError } from '../refdata/refdata-files.js';
import {
  apiDatabaseSettings,
  ConfigError,
  configSchema,
  exitOnConfigError,
  parseConfig,
  parseIdentityJobConfig,
  parseMigratorConfig,
  parseRefdataSyncConfig,
  parseWorkerConfig,
  removeIdentityJobSecret,
  apiAuthzSettings,
  parseAuthzBootstrapConfig,
  parseAuthzDeployConfig,
  parseAuthzSyncConfig,
  removeAuthzForeignKeys,
  removeWorkerForeignKeys,
  auditReaderDatabaseSettings,
  apiCacheSettings,
  removeMigratorSecret,
  removeRefdataSyncSecret,
  apiHqDatabaseSettings,
  workerIdentityJobConfig,
  isLoopbackHost,
} from './config.js';

// Smallest valid environment outside production: only NODE_ENV has no
// default. Production also needs https sign-in URLs (see below).
const validEnv = { NODE_ENV: 'test' };
/**
 * The settings every production test needs: https sign-in URLs and, since
 * Milestone 1 task 6, a files bucket that is not the local one.
 */
const HTTPS_AUTH = {
  AUTH_ISSUER: 'https://id.example.com/realms/ivu',
  AUTH_JWKS_URI: 'https://id.example.com/realms/ivu/protocol/openid-connect/certs',
  FILES_BUCKET: 'ivu-pilot-files-fake',
};

describe('the video provider (Milestone 2 task 26)', () => {
  it('fails to start in production with the local fake', () => {
    expect(() =>
      parseConfig({
        ...HTTPS_AUTH,
        NODE_ENV: 'production',
        VIDEO_PROVIDER: 'local-fake',
        VIDEO_SIGNING_SECRET: 'example-video-signing-secret-for-tests-00',
      }),
    ).toThrow(/VIDEO_PROVIDER/);
  });

  it('needs the signing key with a provider', () => {
    expect(() => parseConfig({ ...validEnv, VIDEO_PROVIDER: 'local-fake' })).toThrow(
      /VIDEO_SIGNING_SECRET/,
    );
  });
});

describe('parseConfig', () => {
  it('applies safe defaults when only NODE_ENV is set', () => {
    const config = parseConfig(validEnv);

    expect(config).toEqual({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: 3000,
      RATE_LIMIT_PRINCIPAL_PER_MINUTE: 300,
      RATE_LIMIT_TENANT_PER_MINUTE: 3000,
      LOG_LEVEL: 'info',
      OTEL_SERVICE_NAME: 'ivu-api',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces',
      AUTH_ISSUER: 'http://localhost:8180/realms/ivu',
      AUTH_JWKS_URI: 'http://localhost:8180/realms/ivu/protocol/openid-connect/certs',
      AUTH_PERSON_AUDIENCE: 'ivu-api',
      AUTH_SERVICE_AUDIENCE: 'ivu-api-service',
      AUTH_PERSON_CLIENT_IDS: ['ivu-applicant', 'ivu-staff'],
      AUTH_SERVICE_CLIENT_IDS: ['ivu-worker'],
      AUTH_REGISTRATION_CLIENT_IDS: ['ivu-applicant'],
      SELF_REGISTRATION_ENABLED: false,
      PUBLIC_INQUIRIES_ENABLED: false,
      ACCOUNTING_EXPORT_PROVIDER: 'none',
      ESIGNATURE_PROVIDER: 'none',
      PAYMENT_PROVIDER: 'none',
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 300,
      PAYMENT_WEBHOOK_RATE_LIMIT_PER_MINUTE: 600,
      VIDEO_PROVIDER: 'none',
      VIDEO_PLAYBACK_TTL_SECONDS: 300,
      AUTH_ALGORITHMS: ['RS256'],
      AUTH_CLOCK_TOLERANCE_SECONDS: 10,
      AUTH_MAX_TOKEN_AGE_SECONDS: 300,
      AUTH_STEP_UP_MAX_AGE_SECONDS: 300,
      DATABASE_HOST: '127.0.0.1',
      DATABASE_PORT: 5432,
      DATABASE_NAME: 'ivu',
      DATABASE_POOL_MAX: 10,
      DATABASE_CONNECTION_TIMEOUT_MS: 5000,
      OPENFGA_API_URL: 'http://localhost:8090',
      OPENFGA_TOKEN_URL: 'http://localhost:8180/realms/ivu/protocol/openid-connect/token',
      OPENFGA_TOKEN_AUDIENCE: 'openfga',
      OPENFGA_API_CLIENT_ID: 'ivu-openfga-api',
      OPENFGA_TIMEOUT_MS: 2000,
      OPENFGA_LIST_OBJECTS_MAX_RESULTS: 500,
      VALKEY_HOST: '127.0.0.1',
      VALKEY_PORT: 6379,
      VALKEY_TLS: false,
      VALKEY_API_USERNAME: 'api',
      AWS_REGION: 'us-east-1',
      FILES_BUCKET: 'ivu-local-files',
    });
  });

  it('reads and converts every setting from the environment', () => {
    const config = parseConfig({
      NODE_ENV: 'development',
      HOST: '0.0.0.0',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      OTEL_SERVICE_NAME: 'ivu-api-test',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.example.com/v1/traces',
    });

    expect(config.PORT).toBe(8080);
    expect(config.HOST).toBe('0.0.0.0');
    expect(config.LOG_LEVEL).toBe('debug');
    expect(config.OTEL_TRACES_EXPORTER).toBe('otlp');
  });

  it('ignores unrelated environment variables', () => {
    const config = parseConfig({ ...validEnv, SOME_OTHER_TOOL_SETTING: 'x' });

    expect(config).not.toHaveProperty('SOME_OTHER_TOOL_SETTING');
  });

  it('returns a frozen object so settings cannot change after startup', () => {
    const config = parseConfig(validEnv);

    expect(Object.isFrozen(config)).toBe(true);
  });

  it('stops startup when a required setting is missing', () => {
    expect(() => parseConfig({})).toThrow(ConfigError);
    expect(() => parseConfig({})).toThrow(/NODE_ENV/);
  });

  it.each([
    ['PORT', 'not-a-number'],
    ['PORT', '0'],
    ['PORT', '65536'],
    ['PORT', '80.5'],
    ['PORT', ''],
    ['HOST', ''],
    ['HOST', 'not a host'],
    ['NODE_ENV', 'staging-typo'],
    ['LOG_LEVEL', 'verbose'],
    ['OTEL_TRACES_EXPORTER', 'jaeger'],
    ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'not-a-url'],
    ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'ftp://collector.example.com'],
  ])('stops startup when %s is invalid (%j)', (name, value) => {
    expect(() => parseConfig({ ...validEnv, [name]: value })).toThrow(ConfigError);
  });

  it('names every invalid setting in one message', () => {
    const error = captureError(() => parseConfig({ PORT: 'abc', LOG_LEVEL: 'loud' }));

    expect(error.message).toContain('NODE_ENV');
    expect(error.message).toContain('PORT');
    expect(error.message).toContain('LOG_LEVEL');
    expect(error.variables).toEqual(['LOG_LEVEL', 'NODE_ENV', 'PORT']);
  });

  it('never prints the rejected values, which may be secrets', () => {
    const fakeSecret = 'fake-secret-value-123';
    const error = captureError(() =>
      parseConfig({
        NODE_ENV: fakeSecret,
        PORT: fakeSecret,
        HOST: `${fakeSecret} x`,
        LOG_LEVEL: fakeSecret,
        OTEL_TRACES_EXPORTER: fakeSecret,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: fakeSecret,
      }),
    );

    expect(error.variables).toHaveLength(6);
    expect(error.message).not.toContain(fakeSecret);
    expect(JSON.stringify(error)).not.toContain(fakeSecret);
  });
});

describe('OTLP endpoint in production', () => {
  const production = { NODE_ENV: 'production', OTEL_TRACES_EXPORTER: 'otlp', ...HTTPS_AUTH };

  it.each([
    'https://collector.example.com/v1/traces',
    'http://localhost:4318/v1/traces',
    'http://127.0.0.1:4318/v1/traces',
    'http://[::1]:4318/v1/traces',
    'http://otel-collector:4318/v1/traces',
  ])('accepts %s (https, loopback or the named sidecar)', (endpoint) => {
    expect(() =>
      parseConfig({ ...production, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint }),
    ).not.toThrow();
  });

  it('refuses plain http to any other host, without printing the endpoint', () => {
    const endpoint = 'http://collector.example.com:4318/v1/traces';

    const error = captureError(() =>
      parseConfig({ ...production, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint }),
    );

    expect(error.variables).toEqual(['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']);
    expect(error.message).toContain('https');
    expect(error.message).not.toContain('collector.example.com');
  });

  it('allows plain http to any host outside production (OTLP)', () => {
    expect(() =>
      parseConfig({
        NODE_ENV: 'development',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.example.com:4318/v1/traces',
      }),
    ).not.toThrow();
  });
});

describe('sign-in settings (threat model IDN-2, IDN-9)', () => {
  const productionAuth = { NODE_ENV: 'production', ...HTTPS_AUTH };

  it('stops production startup when the sign-in URLs and the files bucket are left at their local defaults', () => {
    const error = captureError(() => parseConfig({ NODE_ENV: 'production' }));

    // FILES_BUCKET: bucket names are global, never the local one (M1-6).
    expect(error.variables).toEqual(['AUTH_ISSUER', 'AUTH_JWKS_URI', 'FILES_BUCKET']);
  });

  it('reads comma-separated client IDs and algorithms, trimming spaces', () => {
    const config = parseConfig({
      NODE_ENV: 'test',
      AUTH_PERSON_CLIENT_IDS: 'ivu-applicant, ivu-staff ,ivu-other',
      AUTH_ALGORITHMS: 'RS256,ES256',
    });

    expect(config.AUTH_PERSON_CLIENT_IDS).toEqual(['ivu-applicant', 'ivu-staff', 'ivu-other']);
    expect(config.AUTH_ALGORITHMS).toEqual(['RS256', 'ES256']);
  });

  it('accepts https issuer and key set URLs in production', () => {
    expect(() => parseConfig(productionAuth)).not.toThrow();
  });

  it.each(['AUTH_ISSUER', 'AUTH_JWKS_URI'])('refuses plain http for %s in production', (name) => {
    const error = captureError(() =>
      parseConfig({ ...productionAuth, [name]: 'http://id.example.com/realms/ivu' }),
    );

    expect(error.variables).toEqual([name]);
  });

  it.each([
    ['AUTH_ALGORITHMS', 'HS256'],
    ['AUTH_ALGORITHMS', 'none'],
    ['AUTH_ALGORITHMS', 'RS256,'],
    ['AUTH_PERSON_CLIENT_IDS', ''],
    ['AUTH_CLOCK_TOLERANCE_SECONDS', '61'],
    ['AUTH_MAX_TOKEN_AGE_SECONDS', '3600'],
    ['AUTH_STEP_UP_MAX_AGE_SECONDS', '0'],
    ['AUTH_ISSUER', 'not-a-url'],
  ])('stops startup when %s is invalid (%j)', (name, value) => {
    expect(() => parseConfig({ NODE_ENV: 'test', [name]: value })).toThrow(ConfigError);
  });

  it('refuses the same audience for person and service tokens', () => {
    const error = captureError(() =>
      parseConfig({ NODE_ENV: 'test', AUTH_SERVICE_AUDIENCE: 'ivu-api' }),
    );

    expect(error.variables).toEqual(['AUTH_SERVICE_AUDIENCE']);
  });

  it('refuses a client ID allowed for both person and service tokens', () => {
    const error = captureError(() =>
      parseConfig({ NODE_ENV: 'test', AUTH_SERVICE_CLIENT_IDS: 'ivu-worker,ivu-staff' }),
    );

    expect(error.variables).toEqual(['AUTH_SERVICE_CLIENT_IDS']);
  });

  it('refuses a registration client that is not a person client (Milestone 1 task 2, IDN-3)', () => {
    const error = captureError(() =>
      parseConfig({ NODE_ENV: 'test', AUTH_REGISTRATION_CLIENT_IDS: 'ivu-applicant,ivu-worker' }),
    );

    expect(error.variables).toEqual(['AUTH_REGISTRATION_CLIENT_IDS']);
  });

  it('keeps self-registration closed in production until the edge CAPTCHA exists (task 12)', () => {
    const error = captureError(() =>
      parseConfig({ ...productionAuth, SELF_REGISTRATION_ENABLED: 'true' }),
    );

    expect(error.variables).toEqual(['SELF_REGISTRATION_ENABLED']);
    expect(parseConfig(productionAuth).SELF_REGISTRATION_ENABLED).toBe(false);
  });

  it('keeps the public inquiry closed in production until the edge CAPTCHA exists (task 33)', () => {
    const error = captureError(() =>
      parseConfig({ ...productionAuth, PUBLIC_INQUIRIES_ENABLED: 'true' }),
    );

    expect(error.variables).toEqual(['PUBLIC_INQUIRIES_ENABLED']);
    expect(parseConfig(productionAuth).PUBLIC_INQUIRIES_ENABLED).toBe(false);
    expect(
      parseConfig({ NODE_ENV: 'development', PUBLIC_INQUIRIES_ENABLED: 'true' })
        .PUBLIC_INQUIRIES_ENABLED,
    ).toBe(true);
  });

  it('lets local development open self-registration, and only with exactly true', () => {
    expect(
      parseConfig({ NODE_ENV: 'development', SELF_REGISTRATION_ENABLED: 'true' })
        .SELF_REGISTRATION_ENABLED,
    ).toBe(true);
    expect(() => parseConfig({ NODE_ENV: 'test', SELF_REGISTRATION_ENABLED: 'yes' })).toThrow(
      ConfigError,
    );
  });

  it('refuses to start in production with the CSV fake accounting export (task 17, FINF-06)', () => {
    const error = captureError(() =>
      parseConfig({ ...productionAuth, ACCOUNTING_EXPORT_PROVIDER: 'csv-fake' }),
    );

    expect(error.variables).toEqual(['ACCOUNTING_EXPORT_PROVIDER']);
    expect(parseConfig(productionAuth).ACCOUNTING_EXPORT_PROVIDER).toBe('none');
    for (const NODE_ENV of ['development', 'test']) {
      expect(
        parseConfig({ NODE_ENV, ACCOUNTING_EXPORT_PROVIDER: 'csv-fake' })
          .ACCOUNTING_EXPORT_PROVIDER,
      ).toBe('csv-fake');
    }
  });

  it('refuses to start in production with the fake e-signature provider (task 20, FMS-06)', () => {
    const error = captureError(() =>
      parseConfig({ ...productionAuth, ESIGNATURE_PROVIDER: 'local-fake' }),
    );

    expect(error.variables).toEqual(['ESIGNATURE_PROVIDER']);
    expect(parseConfig(productionAuth).ESIGNATURE_PROVIDER).toBe('none');
    for (const NODE_ENV of ['development', 'test']) {
      expect(parseConfig({ NODE_ENV, ESIGNATURE_PROVIDER: 'local-fake' }).ESIGNATURE_PROVIDER).toBe(
        'local-fake',
      );
    }
  });

  it('refuses to start in production with the fake payment provider (task 31, CMS-FIN-02)', () => {
    const secret = 'example-webhook-secret-for-tests-only-0000';
    const error = captureError(() =>
      parseConfig({ ...productionAuth, PAYMENT_PROVIDER: 'fake', PAYMENT_WEBHOOK_SECRET: secret }),
    );

    expect(error.variables).toEqual(['PAYMENT_PROVIDER']);
    expect(parseConfig(productionAuth).PAYMENT_PROVIDER).toBe('none');
    for (const NODE_ENV of ['development', 'test']) {
      expect(
        parseConfig({ NODE_ENV, PAYMENT_PROVIDER: 'fake', PAYMENT_WEBHOOK_SECRET: secret })
          .PAYMENT_PROVIDER,
      ).toBe('fake');
    }
  });

  it('needs a webhook signing secret of at least 32 characters for a payment provider', () => {
    expect(
      captureError(() => parseConfig({ NODE_ENV: 'test', PAYMENT_PROVIDER: 'fake' })).variables,
    ).toEqual(['PAYMENT_WEBHOOK_SECRET']);
    expect(
      captureError(() =>
        parseConfig({
          NODE_ENV: 'test',
          PAYMENT_PROVIDER: 'fake',
          PAYMENT_WEBHOOK_SECRET: 'short',
        }),
      ).variables,
    ).toEqual(['PAYMENT_WEBHOOK_SECRET']);
  });

  it('does not read the identity admin client secret (kept out of the API runtime)', () => {
    const config = parseConfig({ NODE_ENV: 'test', AUTH_IDP_ADMIN_CLIENT_SECRET: 'fake-secret' });

    expect(JSON.stringify(config)).not.toContain('fake-secret');
  });
});

describe('exitOnConfigError', () => {
  it('prints the message to stderr and ends the process with exit code 1', () => {
    const exitCodes: unknown[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCodes.push(code);
      return undefined as never;
    });
    const stderr: string[] = [];
    try {
      exitOnConfigError(
        captureError(() => parseConfig({ NODE_ENV: 'production', PORT: 'fake-secret-123' })),
        (text) => stderr.push(text),
      );
    } finally {
      exit.mockRestore();
    }

    expect(exitCodes).toEqual([1]);
    expect(stderr.join('')).toContain('PORT');
    expect(stderr.join('')).not.toContain('fake-secret-123');
  });

  it('re-throws errors that are not configuration errors', () => {
    const other = new Error('something else');

    expect(() => exitOnConfigError(other)).toThrow(other);
  });
});

function captureError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('Expected a ConfigError.');
}

describe('parseMigratorConfig (D17)', () => {
  const url = 'postgresql://app_migrator:test-only-not-a-secret@127.0.0.1:5432/ivu';

  it('reads the migrator connection URL', () => {
    expect(parseMigratorConfig({ MIGRATOR_DATABASE_URL: url }).MIGRATOR_DATABASE_URL).toBe(url);
  });

  it.each([
    ['missing', undefined],
    ['not a postgres URL', 'https://example.com/ivu'],
    ['another login role', url.replace('app_migrator', 'app_api')],
  ])('stops when the URL is %s, without printing it', (_label, value) => {
    const error = captureError(() => parseMigratorConfig({ MIGRATOR_DATABASE_URL: value }));

    expect(error.variables).toEqual(['MIGRATOR_DATABASE_URL']);
    expect(error.message).not.toContain('test-only-not-a-secret');
  });

  it('keeps the migrator credentials out of the API configuration', () => {
    expect(Object.keys(configSchema.shape)).not.toContain('MIGRATOR_DATABASE_URL');
    expect(parseConfig({ ...validEnv, MIGRATOR_DATABASE_URL: url })).not.toHaveProperty(
      'MIGRATOR_DATABASE_URL',
    );
  });
});

describe('removeMigratorSecret (D17, review S6)', () => {
  const url = 'postgresql://app_migrator:test-only-not-a-secret@127.0.0.1:5432/ivu';

  it('removes the migrator URL from the environment with a warning outside production', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      MIGRATOR_DATABASE_URL: url,
    };
    const warnings: string[] = [];

    removeMigratorSecret(env, (text) => warnings.push(text));

    expect(env).not.toHaveProperty('MIGRATOR_DATABASE_URL');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('MIGRATOR_DATABASE_URL');
    expect(warnings[0]).not.toContain('test-only-not-a-secret');
  });

  it('stops startup in production when the migrator URL is set, without printing it', () => {
    const env = { NODE_ENV: 'production', MIGRATOR_DATABASE_URL: url };

    const error = captureError(() => removeMigratorSecret(env, () => undefined));

    expect(error.variables).toEqual(['MIGRATOR_DATABASE_URL']);
    expect(error.message).not.toContain('test-only-not-a-secret');
  });

  it('does nothing when the migrator URL is not set', () => {
    const env = { NODE_ENV: 'production' };
    const warnings: string[] = [];

    removeMigratorSecret(env, (text) => warnings.push(text));

    expect(env).toEqual({ NODE_ENV: 'production' });
    expect(warnings).toEqual([]);
  });
});

describe('parseRefdataSyncConfig (D2, Milestone 1 task 1)', () => {
  const url = 'postgresql://app_refdata_sync:test-only-not-a-secret@127.0.0.1:5432/ivu';

  it('reads the reference-data sync connection URL', () => {
    expect(
      parseRefdataSyncConfig({ NODE_ENV: 'production', REFDATA_SYNC_DATABASE_URL: url })
        .REFDATA_SYNC_DATABASE_URL,
    ).toBe(url);
  });

  it.each([
    ['missing', undefined],
    ['not a postgres URL', 'https://example.com/ivu'],
    ['another login role', url.replace('app_refdata_sync', 'app_api')],
    ['the migrator', url.replace('app_refdata_sync', 'app_migrator')],
  ])('stops when the URL is %s, without printing it', (_label, value) => {
    const error = captureError(() =>
      parseRefdataSyncConfig({ NODE_ENV: 'test', REFDATA_SYNC_DATABASE_URL: value }),
    );

    expect(error.variables).toEqual(['REFDATA_SYNC_DATABASE_URL']);
    expect(error.message).not.toContain('test-only-not-a-secret');
  });

  it('keeps the sync credentials out of the API configuration', () => {
    expect(Object.keys(configSchema.shape)).not.toContain('REFDATA_SYNC_DATABASE_URL');
  });

  it('allows the fake fixture rows only when the config says development or test (fix round 1, D2)', () => {
    const allowed = (nodeEnv: string) => {
      const config = parseRefdataSyncConfig({ NODE_ENV: nodeEnv, REFDATA_SYNC_DATABASE_URL: url });
      try {
        assertFixturesAllowed(config.NODE_ENV);
        return true;
      } catch (error) {
        if (error instanceof RefdataFixturesRefusedError) return false;
        throw error;
      }
    };

    expect(allowed('development')).toBe(true);
    expect(allowed('test')).toBe(true);
    expect(allowed('production')).toBe(false);
  });

  it('stops when NODE_ENV is missing', () => {
    const error = captureError(() => parseRefdataSyncConfig({ REFDATA_SYNC_DATABASE_URL: url }));

    expect(error.variables).toEqual(['NODE_ENV']);
  });
});

describe('removeRefdataSyncSecret (D2, Milestone 1 task 1)', () => {
  const url = 'postgresql://app_refdata_sync:test-only-not-a-secret@127.0.0.1:5432/ivu';

  it('removes the sync URL from the environment with a warning outside production', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      REFDATA_SYNC_DATABASE_URL: url,
    };
    const warnings: string[] = [];

    removeRefdataSyncSecret(env, (text) => warnings.push(text));

    expect(env).not.toHaveProperty('REFDATA_SYNC_DATABASE_URL');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('test-only-not-a-secret');
  });

  it('stops startup in production when the sync URL is set, without printing it', () => {
    const env = { NODE_ENV: 'production', REFDATA_SYNC_DATABASE_URL: url };

    const error = captureError(() => removeRefdataSyncSecret(env, () => undefined));

    expect(error.variables).toEqual(['REFDATA_SYNC_DATABASE_URL']);
    expect(error.message).not.toContain('test-only-not-a-secret');
  });
});
/** Production email settings: SES and a sender outside the example domains (M1-7). */
const PRODUCTION_EMAIL = {
  EMAIL_PROVIDER: 'ses',
  // Clearly fake, but not a reserved name, which production refuses.
  EMAIL_FROM_ADDRESS: 'notifications@mail.ivu-pilot-fake-sender.org',
} as const;

describe('parseWorkerConfig (task 10)', () => {
  // Obviously fake local values only.
  const workerEnv = {
    NODE_ENV: 'development',
    DATABASE_WORKER_PASSWORD: 'local-worker-not-a-secret',
    DATABASE_OUTBOX_RELAY_PASSWORD: 'local-relay-not-a-secret',
    VALKEY_WORKER_PASSWORD: 'local-valkey-worker-not-a-secret',
    DOMAIN_EVENTS_TOPIC_ARN: 'arn:aws:sns:us-east-1:000000000000:ivu-local-domain-events',
    DOMAIN_EVENTS_QUEUE_URL: 'http://localhost:4566/000000000000/ivu-local-domain-events',
    DOMAIN_EVENTS_DLQ_URL: 'http://localhost:4566/000000000000/ivu-local-domain-events-dlq',
    OPENFGA_STORE_ID: '01JF0000000000000000000STA',
    OPENFGA_AUTHORIZATION_MODEL_ID: '01JF0000000000000000000MDA',
    OPENFGA_SYNC_CLIENT_SECRET: 'local-openfga-sync-not-a-secret',
  };

  it('applies local defaults and needs only the passwords and the topic', () => {
    const config = parseWorkerConfig(workerEnv);

    expect(config).toMatchObject({
      DATABASE_HOST: '127.0.0.1',
      DATABASE_PORT: 5432,
      DATABASE_NAME: 'ivu',
      VALKEY_HOST: '127.0.0.1',
      VALKEY_PORT: 6379,
      VALKEY_WORKER_USERNAME: 'worker',
      VALKEY_TLS: false,
      AWS_REGION: 'us-east-1',
    });
    expect(config.AUDIT_CLUSTER_CODE).toBeUndefined();
    expect(config.AWS_ENDPOINT_URL).toBeUndefined();
    expect(config.DATABASE_AUDIT_SEALER_PASSWORD).toBeUndefined();
  });

  it('stops startup without the passwords or the topic, naming only the variables', () => {
    let error: unknown;
    try {
      parseWorkerConfig({ NODE_ENV: 'development' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).variables).toEqual([
      'DATABASE_OUTBOX_RELAY_PASSWORD',
      'DATABASE_WORKER_PASSWORD',
      'DOMAIN_EVENTS_DLQ_URL',
      'DOMAIN_EVENTS_QUEUE_URL',
      'DOMAIN_EVENTS_TOPIC_ARN',
      'OPENFGA_AUTHORIZATION_MODEL_ID',
      'OPENFGA_STORE_ID',
      'OPENFGA_SYNC_CLIENT_SECRET',
      'VALKEY_WORKER_PASSWORD',
    ]);
  });

  it('requires TLS to PostgreSQL and Valkey in production and refuses the emulator endpoint', () => {
    let error: unknown;
    try {
      parseWorkerConfig({
        ...workerEnv,
        ...HTTPS_AUTH,
        NODE_ENV: 'production',
        AWS_ENDPOINT_URL: 'http://localhost:4566',
        DATABASE_SSL: 'off',
      });
    } catch (caught) {
      error = caught;
    }
    expect((error as ConfigError).variables).toEqual([
      'AUDIT_CLUSTER_CODE',
      'AWS_ENDPOINT_URL',
      'DATABASE_SSL',
      'EMAIL_FROM_ADDRESS',
      'EMAIL_PROVIDER',
      'MALWARE_SCANNER',
      'OPENFGA_API_URL',
      'OPENFGA_TOKEN_URL',
      'VALKEY_TLS',
    ]);
    expect(
      parseWorkerConfig({
        ...workerEnv,
        ...HTTPS_AUTH,
        ...PRODUCTION_EMAIL,
        MALWARE_SCANNER: 'guardduty',
        NODE_ENV: 'production',
        VALKEY_TLS: 'true',
        AUDIT_CLUSTER_CODE: 'cell-1',
        OPENFGA_API_URL: 'https://openfga.example.com',
        OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
      }).VALKEY_TLS,
    ).toBe(true);
  });

  // Milestone 1 task 7 and the rule "fakes never reach production".
  it('refuses to start in production with the local mail sink (config test, M1-7)', () => {
    const production = {
      ...workerEnv,
      ...HTTPS_AUTH,
      NODE_ENV: 'production',
      VALKEY_TLS: 'true',
      AUDIT_CLUSTER_CODE: 'cell-1',
      OPENFGA_API_URL: 'https://openfga.example.com',
      OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
      EMAIL_FROM_ADDRESS: PRODUCTION_EMAIL.EMAIL_FROM_ADDRESS,
      MALWARE_SCANNER: 'guardduty',
    };
    // Unset: the default is the local sink, so production must choose SES.
    expect(captureError(() => parseWorkerConfig(production)).variables).toEqual(['EMAIL_PROVIDER']);
    const explicit = captureError(() =>
      parseWorkerConfig({ ...production, EMAIL_PROVIDER: 'local-sink' }),
    );
    expect(explicit.variables).toEqual(['EMAIL_PROVIDER']);
    expect(explicit.message).toContain('development and test only');
    expect(parseWorkerConfig({ ...production, EMAIL_PROVIDER: 'ses' }).EMAIL_PROVIDER).toBe('ses');
  });

  it('allows the local mail sink in development and test only (M1-7)', () => {
    for (const nodeEnv of ['development', 'test']) {
      const config = parseWorkerConfig({
        ...workerEnv,
        NODE_ENV: nodeEnv,
        AUDIT_CLUSTER_CODE: 'cell-test',
      });
      expect(config).toMatchObject({
        EMAIL_PROVIDER: 'local-sink',
        EMAIL_LOCAL_SINK_URL: 'http://localhost:8025',
        EMAIL_FROM_ADDRESS: 'notifications@example.com',
      });
    }
  });

  it.each([
    'no-reply@mail.example.org',
    'no-reply@example.com',
    'no-reply@ivu.example',
    'no-reply@mail.ivu.test',
    'no-reply@ivu.invalid',
    'no-reply@localhost',
  ])('refuses the reserved sender %s in production (RFC 2606, RFC 6761; M1-7)', (address) => {
    const error = captureError(() =>
      parseWorkerConfig({
        ...workerEnv,
        ...HTTPS_AUTH,
        NODE_ENV: 'production',
        VALKEY_TLS: 'true',
        AUDIT_CLUSTER_CODE: 'cell-1',
        OPENFGA_API_URL: 'https://openfga.example.com',
        OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
        EMAIL_PROVIDER: 'ses',
        EMAIL_FROM_ADDRESS: address,
        MALWARE_SCANNER: 'guardduty',
      }),
    );
    expect(error.variables).toEqual(['EMAIL_FROM_ADDRESS']);
  });

  it('refuses an example sender address in production (M1-7)', () => {
    const error = captureError(() =>
      parseWorkerConfig({
        ...workerEnv,
        ...HTTPS_AUTH,
        NODE_ENV: 'production',
        VALKEY_TLS: 'true',
        AUDIT_CLUSTER_CODE: 'cell-1',
        OPENFGA_API_URL: 'https://openfga.example.com',
        OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
        EMAIL_PROVIDER: 'ses',
        EMAIL_FROM_ADDRESS: 'no-reply@mail.example.org',
        MALWARE_SCANNER: 'guardduty',
      }),
    );
    expect(error.variables).toEqual(['EMAIL_FROM_ADDRESS']);
  });

  // Milestone 1 task 6 and the rule "fakes never reach production".
  it('refuses to start in production with the fake malware scanner (config test, M1-6)', () => {
    const production = {
      ...workerEnv,
      ...HTTPS_AUTH,
      ...PRODUCTION_EMAIL,
      NODE_ENV: 'production',
      VALKEY_TLS: 'true',
      AUDIT_CLUSTER_CODE: 'cell-1',
      OPENFGA_API_URL: 'https://openfga.example.com',
      OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
    };
    // Unset: the default is the fake, so production must choose GuardDuty.
    expect(captureError(() => parseWorkerConfig(production)).variables).toEqual([
      'MALWARE_SCANNER',
    ]);
    const explicit = captureError(() =>
      parseWorkerConfig({ ...production, MALWARE_SCANNER: 'local-fake' }),
    );
    expect(explicit.variables).toEqual(['MALWARE_SCANNER']);
    expect(explicit.message).toContain('development and test only');
    expect(parseWorkerConfig({ ...production, MALWARE_SCANNER: 'guardduty' }).MALWARE_SCANNER).toBe(
      'guardduty',
    );
  });

  it('allows the fake malware scanner in development and test only (M1-6)', () => {
    for (const nodeEnv of ['development', 'test']) {
      const config = parseWorkerConfig({
        ...workerEnv,
        NODE_ENV: nodeEnv,
        AUDIT_CLUSTER_CODE: 'cell-test',
      });
      expect(config).toMatchObject({
        MALWARE_SCANNER: 'local-fake',
        FILES_BUCKET: 'ivu-local-files',
      });
    }
  });

  it('is not read by the API: the API schema ignores the worker variables', () => {
    expect(parseConfig({ ...workerEnv })).not.toHaveProperty('DATABASE_WORKER_PASSWORD');
  });
});

describe('API file storage settings (M1-6)', () => {
  it('defaults to the local files bucket and allows the emulator outside production', () => {
    const config = parseConfig({ ...validEnv, AWS_ENDPOINT_URL: 'http://localhost:4566' });

    expect(config).toMatchObject({
      FILES_BUCKET: 'ivu-local-files',
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: 'http://localhost:4566',
    });
  });

  it('refuses the emulator endpoint and an invalid bucket name in the API too', () => {
    expect(
      captureError(() =>
        parseConfig({
          NODE_ENV: 'production',
          ...HTTPS_AUTH,
          AWS_ENDPOINT_URL: 'http://localhost:4566',
        }),
      ).variables,
    ).toEqual(['AWS_ENDPOINT_URL']);
    expect(
      captureError(() => parseConfig({ ...validEnv, FILES_BUCKET: 'Not_A_Bucket' })).variables,
    ).toEqual(['FILES_BUCKET']);
  });
});

describe('API database settings (D17, D21; task 12)', () => {
  it('logs in as app_api only, with TLS off locally by default', () => {
    const settings = apiDatabaseSettings(
      parseConfig({ ...validEnv, DATABASE_API_PASSWORD: 'test-only-not-a-secret' }),
    );

    expect(settings).toEqual({
      host: '127.0.0.1',
      port: 5432,
      database: 'ivu',
      user: 'app_api',
      password: 'test-only-not-a-secret',
      ssl: false,
      max: 10,
      connectionTimeoutMillis: 5000,
    });
  });

  it('reads a longer connection timeout for busy test machines', () => {
    const settings = apiDatabaseSettings(
      parseConfig({
        ...validEnv,
        DATABASE_API_PASSWORD: 'test-only-not-a-secret',
        DATABASE_CONNECTION_TIMEOUT_MS: '30000',
      }),
    );

    expect(settings.connectionTimeoutMillis).toBe(30_000);
  });

  it.each(['0', '999', '60001', '1500.5', 'soon'])(
    'stops startup when DATABASE_CONNECTION_TIMEOUT_MS is %j',
    (value) => {
      const error = captureError(() =>
        parseConfig({ ...validEnv, DATABASE_CONNECTION_TIMEOUT_MS: value }),
      );

      expect(error.variables).toEqual(['DATABASE_CONNECTION_TIMEOUT_MS']);
    },
  );

  it('uses verified TLS in production by default and refuses TLS off there', () => {
    const production = { NODE_ENV: 'production', ...HTTPS_AUTH, DATABASE_API_PASSWORD: 'x' };

    expect(apiDatabaseSettings(parseConfig(production)).ssl).toEqual({ rejectUnauthorized: true });
    expect(
      captureError(() => parseConfig({ ...production, DATABASE_SSL: 'off' })).variables,
    ).toEqual(['DATABASE_SSL']);
  });

  it('stops startup without the password: the sign-in guard needs the database', () => {
    const error = captureError(() => apiDatabaseSettings(parseConfig(validEnv)));

    expect(error.variables).toEqual(['DATABASE_API_PASSWORD']);
  });
});

describe('identity job settings (decision log 2026-12-17)', () => {
  const secret = 'test-only-identity-admin-secret';

  it('reads the Keycloak admin client secret for the jobs only', () => {
    const config = parseIdentityJobConfig({
      NODE_ENV: 'test',
      IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: secret,
    });

    expect(config.IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID).toBe('ivu-api-identity-admin');
    expect(Object.keys(configSchema.shape)).not.toContain('IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET');
  });

  it('stops when the secret is missing, without printing values', () => {
    const error = captureError(() => parseIdentityJobConfig({ NODE_ENV: 'test' }));

    expect(error.variables).toEqual(['IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET']);
  });

  it('removes the secret from the API environment, and refuses it in production', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: secret,
    };
    const warnings: string[] = [];
    removeIdentityJobSecret(env, (text) => warnings.push(text));

    expect(env).not.toHaveProperty('IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET');
    expect(warnings.join('')).not.toContain(secret);
    const error = captureError(() =>
      removeIdentityJobSecret(
        { NODE_ENV: 'production', IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: secret },
        () => undefined,
      ),
    );
    expect(error.message).not.toContain(secret);
  });
});

describe('authorization settings (task 13, Milestone 1 task 5; threat model FGA-1, VK-1)', () => {
  const STORE = '01JF0000000000000000000STA';
  const MODEL = '01JF0000000000000000000MDA';
  const apiSecret = 'test-only-openfga-api-secret-123';
  const signingKey = 'test-only-context-signing-key-of-32-chars';

  it('needs the store, the pinned model, the API client secret and the signing key to start', () => {
    const error = captureError(() => apiAuthzSettings(parseConfig({ NODE_ENV: 'test' })));

    expect(error.variables).toEqual([
      'OPENFGA_STORE_ID',
      'OPENFGA_AUTHORIZATION_MODEL_ID',
      'OPENFGA_API_CLIENT_SECRET',
      'AUTHZ_CONTEXT_SIGNING_KEY',
    ]);
  });

  it('reads them with the local client defaults, treating an empty value as unset', () => {
    const settings = apiAuthzSettings(
      parseConfig({
        NODE_ENV: 'test',
        OPENFGA_STORE_ID: STORE,
        OPENFGA_AUTHORIZATION_MODEL_ID: MODEL,
        OPENFGA_API_CLIENT_SECRET: apiSecret,
        AUTHZ_CONTEXT_SIGNING_KEY: signingKey,
      }),
    );

    expect(settings).toMatchObject({
      storeId: STORE,
      authorizationModelId: MODEL,
      timeoutMs: 2000,
      credentials: {
        tokenUrl: 'http://localhost:8180/realms/ivu/protocol/openid-connect/token',
        audience: 'openfga',
        clientId: 'ivu-openfga-api',
        clientSecret: apiSecret,
      },
    });
    expect(settings.contextSigningKey.length).toBe(signingKey.length);
    expect(
      parseConfig({ NODE_ENV: 'test', OPENFGA_STORE_ID: '' }).OPENFGA_STORE_ID,
    ).toBeUndefined();
  });

  it('refuses a short secret, a malformed model id, a token URL without a path and plain http in production', () => {
    expect(
      captureError(() => parseConfig({ NODE_ENV: 'test', AUTHZ_CONTEXT_SIGNING_KEY: 'short' }))
        .variables,
    ).toEqual(['AUTHZ_CONTEXT_SIGNING_KEY']);
    expect(
      captureError(() => parseConfig({ NODE_ENV: 'test', OPENFGA_API_CLIENT_SECRET: 'short' }))
        .variables,
    ).toEqual(['OPENFGA_API_CLIENT_SECRET']);
    expect(
      captureError(() =>
        parseConfig({ NODE_ENV: 'test', OPENFGA_AUTHORIZATION_MODEL_ID: 'latest' }),
      ).variables,
    ).toEqual(['OPENFGA_AUTHORIZATION_MODEL_ID']);
    // The SDK would append /oauth/token to a bare host (not Keycloak's path).
    expect(
      captureError(() =>
        parseConfig({ NODE_ENV: 'test', OPENFGA_TOKEN_URL: 'http://localhost:8180/' }),
      ).variables,
    ).toEqual(['OPENFGA_TOKEN_URL']);
    const production = {
      NODE_ENV: 'production',
      ...HTTPS_AUTH,
      OPENFGA_API_URL: 'https://openfga.example.com',
      OPENFGA_TOKEN_URL: 'https://id.example.com/realms/ivu/protocol/openid-connect/token',
      OPENFGA_STORE_ID: STORE,
      OPENFGA_AUTHORIZATION_MODEL_ID: MODEL,
      OPENFGA_API_CLIENT_SECRET: apiSecret,
      AUTHZ_CONTEXT_SIGNING_KEY: signingKey,
    };
    expect(apiAuthzSettings(parseConfig(production)).apiUrl).toBe('https://openfga.example.com');
    for (const name of ['OPENFGA_API_URL', 'OPENFGA_TOKEN_URL'] as const) {
      const error = captureError(() =>
        apiAuthzSettings(parseConfig({ ...production, [name]: 'http://plain.example.com/x' })),
      );
      expect(error.variables).toEqual([name]);
      expect(error.message).not.toContain(apiSecret);
    }
  });

  it('keeps the sync and deploy secrets out of the API schema and environment (FGA-1)', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      OPENFGA_SYNC_CLIENT_SECRET: 'test-only-sync-secret-1234567',
      OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
      OPENFGA_SYNC_KEY: 'test-only-retired-sync-key-1',
    };
    const warnings: string[] = [];
    removeAuthzForeignKeys(env, (text) => warnings.push(text));

    expect(env).toEqual({ NODE_ENV: 'development' });
    expect(warnings.join('')).not.toContain('test-only');
    for (const name of ['OPENFGA_SYNC_CLIENT_SECRET', 'OPENFGA_DEPLOY_CLIENT_SECRET']) {
      expect(Object.keys(configSchema.shape)).not.toContain(name);
    }
    const error = captureError(() =>
      removeAuthzForeignKeys(
        { NODE_ENV: 'production', OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-1234' },
        () => undefined,
      ),
    );
    expect(error.variables).toEqual(['OPENFGA_DEPLOY_CLIENT_SECRET']);
    expect(error.message).not.toContain('test-only');
  });

  it('gives the sync worker and the deployment their own clients', () => {
    const sync = parseAuthzSyncConfig({
      NODE_ENV: 'test',
      OPENFGA_STORE_ID: STORE,
      OPENFGA_AUTHORIZATION_MODEL_ID: MODEL,
      OPENFGA_SYNC_CLIENT_SECRET: 'test-only-sync-secret-1234567',
    });
    expect(sync).toMatchObject({
      OPENFGA_SYNC_CLIENT_ID: 'ivu-openfga-sync',
      OPENFGA_SYNC_CLIENT_SECRET: 'test-only-sync-secret-1234567',
    });
    expect(
      parseAuthzDeployConfig({
        NODE_ENV: 'test',
        OPENFGA_STORE_ID: STORE,
        OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
      }).OPENFGA_DEPLOY_CLIENT_ID,
    ).toBe('ivu-openfga-deploy');
    // The deploy client cannot create stores (access control), so the store is required.
    expect(
      captureError(() =>
        parseAuthzDeployConfig({
          NODE_ENV: 'test',
          OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
        }),
      ).variables,
    ).toEqual(['OPENFGA_STORE_ID']);
    expect(captureError(() => parseAuthzSyncConfig({ NODE_ENV: 'test' })).variables).toContain(
      'OPENFGA_SYNC_CLIENT_SECRET',
    );
    expect(
      captureError(() =>
        parseAuthzSyncConfig({
          NODE_ENV: 'production',
          OPENFGA_API_URL: 'https://openfga.example.com',
          OPENFGA_STORE_ID: STORE,
          OPENFGA_AUTHORIZATION_MODEL_ID: MODEL,
          OPENFGA_SYNC_CLIENT_SECRET: 'test-only-sync-secret-1234567',
        }),
      ).variables,
    ).toEqual(['OPENFGA_TOKEN_URL']);
  });

  it('reads the bootstrap settings: the bootstrap server, the deploy client, optional ids', () => {
    const config = parseAuthzBootstrapConfig({
      NODE_ENV: 'development',
      OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
      OPENFGA_ACCESS_CONTROL_STORE_ID: '',
    });

    expect(config).toMatchObject({
      OPENFGA_BOOTSTRAP_API_URL: 'http://localhost:8092',
      OPENFGA_API_CLIENT_ID: 'ivu-openfga-api',
      OPENFGA_SYNC_CLIENT_ID: 'ivu-openfga-sync',
      OPENFGA_DEPLOY_CLIENT_ID: 'ivu-openfga-deploy',
    });
    expect(config.OPENFGA_ACCESS_CONTROL_STORE_ID).toBeUndefined();
    expect(config.OPENFGA_STORE_ID).toBeUndefined();
    expect(captureError(() => parseAuthzBootstrapConfig({ NODE_ENV: 'test' })).variables).toEqual([
      'OPENFGA_DEPLOY_CLIENT_SECRET',
    ]);
    expect(
      captureError(() =>
        parseAuthzBootstrapConfig({
          NODE_ENV: 'production',
          OPENFGA_BOOTSTRAP_API_URL: 'https://openfga-bootstrap.example.com',
          OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
        }),
      ).variables,
    ).toEqual(['OPENFGA_TOKEN_URL']);
  });
});

describe('API cache settings and worker key separation (task 13; VK-1, FGA-1)', () => {
  it('needs the Valkey api password to start, and TLS in production', () => {
    expect(
      captureError(() => apiCacheSettings(parseConfig({ NODE_ENV: 'test' }))).variables,
    ).toEqual(['VALKEY_API_PASSWORD']);
    expect(
      apiCacheSettings(parseConfig({ NODE_ENV: 'test', VALKEY_API_PASSWORD: 'local-not-secret' })),
    ).toEqual({
      host: '127.0.0.1',
      port: 6379,
      username: 'api',
      password: 'local-not-secret',
      tls: false,
    });
    expect(
      captureError(() =>
        apiCacheSettings(
          parseConfig({ NODE_ENV: 'production', ...HTTPS_AUTH, VALKEY_API_PASSWORD: 'x' }),
        ),
      ).variables,
    ).toEqual(['VALKEY_TLS']);
  });

  it('removes the API keys from the worker environment, and refuses them in production', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      OPENFGA_API_CLIENT_SECRET: 'test-only-api-secret-1234567',
      OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
      OPENFGA_API_KEY: 'test-only-retired-api-key-1',
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
    };
    const warnings: string[] = [];
    removeWorkerForeignKeys(env, (text) => warnings.push(text));

    expect(env).toEqual({ NODE_ENV: 'development' });
    expect(warnings.join('')).not.toContain('test-only');
    expect(
      captureError(() =>
        removeWorkerForeignKeys(
          {
            NODE_ENV: 'production',
            AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
          },
          () => undefined,
        ),
      ).variables,
    ).toEqual(['AUTHZ_CONTEXT_SIGNING_KEY']);
  });
});

describe('CORS origins (owner decision 2026-12-19, threat model API-8)', () => {
  const parse = (origins: string, nodeEnv = 'test') =>
    parseConfig({ NODE_ENV: nodeEnv, CORS_ALLOWED_ORIGINS: origins });

  it('accepts an exact list of origins', () => {
    expect(parse('http://localhost:3100, https://portal.example.com').CORS_ALLOWED_ORIGINS).toEqual(
      ['http://localhost:3100', 'https://portal.example.com'],
    );
  });

  it('means no origin when unset or empty', () => {
    expect(parseConfig({ NODE_ENV: 'test' }).CORS_ALLOWED_ORIGINS).toBeUndefined();
    expect(parse('').CORS_ALLOWED_ORIGINS).toBeUndefined();
  });

  it.each([
    ['a wildcard', '*'],
    ['the null origin', 'null'],
    ['a pattern', 'https://*.example.com'],
    ['a path', 'https://portal.example.com/app'],
    ['a trailing slash', 'https://portal.example.com/'],
    ['upper case', 'https://Portal.example.com'],
    ['another scheme', 'ftp://portal.example.com'],
  ])('refuses %s', (_label, origin) => {
    const error = (() => {
      try {
        parse(origin);
        return undefined;
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).variables).toEqual(['CORS_ALLOWED_ORIGINS']);
  });

  it.each([
    ['http in production', 'http://portal.example.com'],
    ['localhost in production', 'https://localhost:3100'],
  ])('refuses %s', (_label, origin) => {
    expect(() => parse(origin, 'production')).toThrow(ConfigError);
  });
});

describe('the API HQ pool and the worker identity jobs (task 14)', () => {
  it('needs DATABASE_API_HQ_PASSWORD and logs in as app_api_hq', () => {
    expect(() => apiHqDatabaseSettings(parseConfig({ NODE_ENV: 'test' }))).toThrow(ConfigError);
    expect(
      apiHqDatabaseSettings(
        parseConfig({ NODE_ENV: 'test', DATABASE_API_HQ_PASSWORD: 'test-only-hq-password' }),
      ),
    ).toMatchObject({ user: 'app_api_hq', password: 'test-only-hq-password', max: 4 });
  });

  it('turns the identity jobs off without a secret outside production, and refuses that in production', () => {
    expect(workerIdentityJobConfig({ NODE_ENV: 'development' })).toBeUndefined();
    expect(() => workerIdentityJobConfig({ NODE_ENV: 'production' })).toThrow(ConfigError);
  });

  it('reads the secret once and removes it from the environment', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: 'test-only-identity-secret',
    };

    const config = workerIdentityJobConfig(env);

    expect(config?.IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET).toBe('test-only-identity-secret');
    expect(env).not.toHaveProperty('IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET');
  });
});

describe('worker never holds the API database passwords (task 14 review S2)', () => {
  it('removes them with a warning outside production and refuses them in production', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      DATABASE_API_PASSWORD: 'test-only-api-password',
      DATABASE_API_HQ_PASSWORD: 'test-only-hq-password',
    };
    const warnings: string[] = [];

    removeWorkerForeignKeys(env, (text) => warnings.push(text));

    expect(env).toEqual({ NODE_ENV: 'development' });
    expect(warnings.join('')).toContain('DATABASE_API_HQ_PASSWORD');
    expect(warnings.join('')).not.toContain('test-only');
    expect(() =>
      removeWorkerForeignKeys(
        { NODE_ENV: 'production', DATABASE_API_HQ_PASSWORD: 'test-only-hq-password' },
        () => undefined,
      ),
    ).toThrow(ConfigError);
  });
});

describe('the API audit reader pool (Milestone 1 task 48)', () => {
  it('is off without a password and logs in as app_audit_reader with a small pool', () => {
    expect(auditReaderDatabaseSettings(parseConfig({ NODE_ENV: 'test' }))).toBeUndefined();
    expect(
      auditReaderDatabaseSettings(
        parseConfig({ NODE_ENV: 'test', DATABASE_AUDIT_READER_PASSWORD: 'test-only-reader' }),
      ),
    ).toMatchObject({ user: 'app_audit_reader', password: 'test-only-reader', max: 2 });
  });

  it('never reaches the worker', () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'development',
      DATABASE_AUDIT_READER_PASSWORD: 'test-only-reader',
    };
    removeWorkerForeignKeys(env, () => undefined);
    expect(env).toEqual({ NODE_ENV: 'development' });
    expect(() =>
      removeWorkerForeignKeys(
        { NODE_ENV: 'production', DATABASE_AUDIT_READER_PASSWORD: 'test-only-reader' },
        () => undefined,
      ),
    ).toThrow(ConfigError);
  });
});

describe('loopback hosts in production CORS origins (task 14 review N1)', () => {
  it.each([
    'localhost',
    'portal.localhost',
    '127.0.0.1',
    '127.1.2.3',
    '0.0.0.0',
    '[::1]',
    '[::]',
    '[::ffff:7f00:1]',
    '[::7f00:1]',
    'localhost.',
    'portal.localhost.',
  ])('treats %s as loopback', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each(['portal.example.com', '10.0.0.1', '[2001:db8::1]', 'localhost.example.com'])(
    'does not treat %s as loopback',
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
    },
  );

  it.each([
    'https://127.0.0.2',
    'https://0.0.0.0',
    'https://portal.localhost',
    'https://[::ffff:127.0.0.1]',
    'https://[::1]:3100',
    'https://[::127.0.0.1]',
    'https://localhost.',
  ])('refuses %s in production', (origin) => {
    expect(() => parseConfig({ NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: origin })).toThrow(
      ConfigError,
    );
  });
});
