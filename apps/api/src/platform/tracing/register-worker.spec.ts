import { readFileSync } from 'node:fs';

// The worker's tracing preload (register-worker.ts) reads the worker's own
// settings and never the API's: the API's loadConfig() removes the worker's
// OpenFGA sync secret from the environment (FGA-1), which stopped the worker
// at startup when it was preloaded with the API's register.ts.

const parseWorkerConfig = vi.fn(() => ({
  OTEL_SERVICE_NAME: 'ivu-worker',
  OTEL_TRACES_EXPORTER: 'none',
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces',
}));
const loadConfig = vi.fn();

vi.mock('../config/config.js', () => ({
  parseWorkerConfig,
  loadConfig,
  exitOnConfigError: (error: unknown) => {
    throw error;
  },
}));

describe('the worker tracing preload', () => {
  it('parses only the worker settings and leaves the worker secrets in place', async () => {
    process.env.OPENFGA_SYNC_CLIENT_SECRET = 'example-sync-secret-for-the-test';
    try {
      await import('./register-worker.js');
      expect(parseWorkerConfig).toHaveBeenCalledWith(process.env);
      expect(loadConfig).not.toHaveBeenCalled();
      expect(process.env.OPENFGA_SYNC_CLIENT_SECRET).toBe('example-sync-secret-for-the-test');
    } finally {
      delete process.env.OPENFGA_SYNC_CLIENT_SECRET;
    }
  });

  it('is the preload of both worker scripts', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };
    for (const name of ['worker:dev', 'worker:start']) {
      expect(pkg.scripts[name]).toContain('--import ./dist/platform/tracing/register-worker.js');
      expect(pkg.scripts[name]).not.toContain('tracing/register.js');
    }
  });

  it('is never the preload of the API scripts, which keep the API register', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };
    for (const name of ['dev', 'start']) {
      expect(pkg.scripts[name]).toContain('--import ./dist/platform/tracing/register.js');
      expect(pkg.scripts[name]).not.toContain('register-worker.js');
    }
  });
});
