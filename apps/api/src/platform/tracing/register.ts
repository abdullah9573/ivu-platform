// Preload file of the API: `node --import ./dist/platform/tracing/register.js dist/main.js`.
// It runs before any application module is loaded, which OpenTelemetry needs
// to patch libraries (ESM and CommonJS). It also validates the configuration
// first, so a bad setting stops the process before anything starts. The
// worker has its own preload (`register-worker.ts`): this one parses the
// API's settings, which removes the worker's secrets from the environment.
import { exitOnConfigError, loadConfig } from '../config/config.js';
import { registerEsmHook } from './esm-hook.js';
import { startTracing } from './tracing.js';

try {
  const config = loadConfig();
  if (config.OTEL_TRACES_EXPORTER !== 'none') {
    registerEsmHook();
    startTracing(config);
  }
} catch (error) {
  exitOnConfigError(error);
}
