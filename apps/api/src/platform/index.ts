// Public entry point of the shared technical code (ADR-009). platform/ holds
// no business rules and never imports from modules/ (enforced by ESLint).
export { loadConfig, parseConfig, exitOnConfigError, ConfigError } from './config/config.js';
export type { AppConfig } from './config/config.js';
export { APP_CONFIG } from './config/config.module.js';
export {
  runWithCorrelationId,
  getCorrelationId,
  getCorrelationContext,
  captureJobContext,
} from './context/correlation-context.js';
export type { CorrelationContext, JobContext } from './context/correlation-context.js';
export { CORRELATION_ID_HEADER, CLIENT_REQUEST_ID_HEADER } from './http/correlation-id.js';
export { createFastifyAdapter } from './http/fastify-adapter.js';
export { isTracingStarted } from './tracing/tracing.js';
export { PlatformModule } from './platform.module.js';
