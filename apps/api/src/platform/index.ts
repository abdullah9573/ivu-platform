// Public entry point of the shared technical code (ADR-009). platform/ holds
// no business rules and never imports from modules/ (enforced by ESLint).
export {
  loadConfig,
  parseConfig,
  parseWorkerConfig,
  removeMigratorSecret,
  removeIdentityJobSecret,
  exitOnConfigError,
  ConfigError,
  apiDatabaseSettings,
  apiAuthzSettings,
  apiCacheSettings,
  parseAuthzDeployConfig,
  parseAuthzSyncConfig,
  removeAuthzForeignKeys,
  removeWorkerForeignKeys,
  parseIdentityJobConfig,
} from './config/config.js';
export type {
  AppConfig,
  ApiDatabaseSettings,
  IdentityJobConfig,
  WorkerConfig,
} from './config/config.js';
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
export { DatabaseIdentityStore, IdentityStoreError } from './auth/database-identity-store.js';
export {
  IDENTITY_PROVIDER_ADMIN,
  KeycloakIdentityAdmin,
  SECOND_FACTOR_TYPES,
} from './auth/keycloak-identity-admin.js';
export type {
  EnrolmentAction,
  IdentityProviderAdmin,
  LoginPolicyRole,
  SecondFactor,
} from './auth/keycloak-identity-admin.js';
export {
  BACKCHANNEL_LOGOUT_EVENT,
  InvalidLogoutTokenError,
  LogoutTokenVerifier,
  recordLogout,
} from './auth/backchannel-logout.js';
export type { LogoutTokenVerifierOptions, VerifiedLogoutToken } from './auth/backchannel-logout.js';
export {
  IdentityJobStore,
  IdentityJobStoreError,
} from './auth/identity-jobs/identity-job-store.js';
export type { GrantJobTarget, ProviderIdentity } from './auth/identity-jobs/identity-job-store.js';
export {
  ENROLMENT_LINK_LIFESPAN_SECONDS,
  LoginPolicySyncJob,
  MfaEnrolmentJob,
  MfaEnrolmentRaceError,
} from './auth/identity-jobs/mfa-enrolment-job.js';
export type { MfaEnrolmentJobResult } from './auth/identity-jobs/mfa-enrolment-job.js';
export {
  OffboardingIncompleteError,
  OffboardingJob,
} from './auth/identity-jobs/offboarding-job.js';
export type { OffboardingJobInput } from './auth/identity-jobs/offboarding-job.js';
export { IDENTITY_JOB_SCHEDULER } from './auth/identity-jobs/identity-job-scheduler.js';
export type {
  GrantJobRequest,
  IdentityJobScheduler,
  OffboardingJobRequest,
} from './auth/identity-jobs/identity-job-scheduler.js';
export * from './authz/index.js';
export * from './cache/index.js';
export * from './key-store/index.js';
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
export { loggingAlertSink } from './alerts/alerts.js';
export type { AlertSink, OperationalAlert } from './alerts/alerts.js';
export * from './outbox/index.js';
export * from './idempotency/index.js';
export * from './jobs/index.js';
export { HorizonMonitor } from './monitoring/horizon-monitor.js';
export type { HorizonMonitorOptions, HorizonObservation } from './monitoring/horizon-monitor.js';
export {
  alertOnChildPartitionGrants,
  alertOnPartitionShortfall,
  alertOnStaleOutboxPartitions,
} from './monitoring/database-alerts.js';
export { WorkerModule, WORKER_CONFIG } from './worker/worker.module.js';
export {
  WorkerRuntime,
  buildWorkerTasks,
  DEFAULT_WORKER_SCHEDULE,
  CORE_OUTBOX_RELAY_NAME,
} from './worker/worker-runtime.js';
export type {
  WorkerAuditDependencies,
  WorkerRuntimeDependencies,
  WorkerSchedule,
} from './worker/worker-runtime.js';
