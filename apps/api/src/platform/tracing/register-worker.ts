// Preload file of the worker: `node --import ./dist/platform/tracing/register-worker.js dist/worker.js`.
// Like the API's `register.ts`, it starts tracing before any application
// module is loaded, but it reads the worker's settings only, and only reads
// them: the API's loadConfig() removes the secrets that only the worker may
// hold (its OpenFGA sync secret and the identity jobs' Keycloak secret,
// FGA-1), so the worker then refused to start. worker.ts still removes the
// foreign secrets and checks every setting itself (and refuses them in
// production) before anything runs.
import { exitOnConfigError, parseWorkerConfig } from '../config/config.js';
import { registerEsmHook } from './esm-hook.js';
import { startTracing } from './tracing.js';

try {
  const config = parseWorkerConfig(process.env);
  if (config.OTEL_TRACES_EXPORTER !== 'none') {
    registerEsmHook();
    startTracing(config);
  }
} catch (error) {
  exitOnConfigError(error);
}
