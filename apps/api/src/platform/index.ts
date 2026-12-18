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
export * from './db/index.js';
export { AuthModule } from './auth/auth.module.js';
export type { AuthModuleOptions } from './auth/auth.module.js';
export {
  CurrentPrincipal,
  PersonRoute,
  PublicRoute,
  RequireStepUp,
  ServiceRoute,
} from './auth/auth.decorators.js';
export { FailClosedIdentityStore, IDENTITY_STORE } from './auth/identity-store.js';
export type {
  AccountStatus,
  IdentityRef,
  IdentityStore,
  PersonAccount,
  ServiceAccount,
  ServiceRef,
  SessionRef,
} from './auth/identity-store.js';
export {
  IDENTITY_PROVIDER_SESSIONS,
  IdentityProviderError,
  KeycloakIdentityProviderSessions,
} from './auth/identity-provider-sessions.js';
export type { IdentityProviderSessions } from './auth/identity-provider-sessions.js';
export type {
  AuthenticationLevel,
  PersonPrincipal,
  Principal,
  PrincipalKind,
  ServicePrincipal,
} from './auth/principal.js';
