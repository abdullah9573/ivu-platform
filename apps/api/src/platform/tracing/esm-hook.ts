import { register as registerAsyncHooks } from 'node:module';
import {
  register as registerSyncHooks,
  supportsSyncHooks,
} from 'import-in-the-middle/register-hooks.mjs';

/**
 * The ESM loader hook (import-in-the-middle) that lets OpenTelemetry patch ES
 * modules too; the preloads (`register.ts`, `register-worker.ts`) install it
 * before any application module loads, and only when tracing is on.
 */
export function registerEsmHook(): void {
  if (supportsSyncHooks()) {
    // In-thread hooks (module.registerHooks); Node.js 24.11.1 and later.
    registerSyncHooks();
  } else {
    // Older Node.js: the off-thread loader (module.register, deprecated in 26).
    registerAsyncHooks('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  }
}
