// Preload file: `node --import ./dist/platform/tracing/register.js dist/main.js`.
// It runs before any application module is loaded, which OpenTelemetry needs
// to patch libraries (ESM and CommonJS). It also validates the configuration
// first, so a bad setting stops the process before anything starts.
import { register as registerAsyncHooks } from 'node:module';
import {
  register as registerSyncHooks,
  supportsSyncHooks,
} from 'import-in-the-middle/register-hooks.mjs';
import { exitOnConfigError, loadConfig } from '../config/config.js';
import { startTracing } from './tracing.js';

/** ESM loader hook (import-in-the-middle) so ES modules can be patched too. */
function registerEsmHook(): void {
  if (supportsSyncHooks()) {
    // In-thread hooks (module.registerHooks); Node.js 24.11.1 and later.
    registerSyncHooks();
  } else {
    // Older Node.js: the off-thread loader (module.register, deprecated in 26).
    registerAsyncHooks('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  }
}

try {
  const config = loadConfig();
  if (config.OTEL_TRACES_EXPORTER !== 'none') {
    registerEsmHook();
    startTracing(config);
  }
} catch (error) {
  exitOnConfigError(error);
}
