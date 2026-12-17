import { ConfigError, exitOnConfigError, parseConfig } from './config.js';

// Smallest valid environment: only NODE_ENV has no default.
const validEnv = { NODE_ENV: 'production' };

describe('parseConfig', () => {
  it('applies safe defaults when only NODE_ENV is set', () => {
    const config = parseConfig(validEnv);

    expect(config).toEqual({
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: 3000,
      LOG_LEVEL: 'info',
      OTEL_SERVICE_NAME: 'ivu-api',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces',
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
  const production = { NODE_ENV: 'production', OTEL_TRACES_EXPORTER: 'otlp' };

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

  it('allows plain http to any host outside production', () => {
    expect(() =>
      parseConfig({
        NODE_ENV: 'development',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.example.com:4318/v1/traces',
      }),
    ).not.toThrow();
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
