// Public entry point of the shared technical code (ADR-009). platform/ holds
// no business rules and never imports from modules/ (enforced by ESLint).
export {
  loadConfig,
  parseConfig,
  parseWorkerConfig,
  removeMigratorSecret,
  removeRefdataSyncSecret,
  removeIdentityJobSecret,
  exitOnConfigError,
  ConfigError,
  apiDatabaseSettings,
  apiAuthzSettings,
  apiCacheSettings,
  apiHqDatabaseSettings,
  auditReaderDatabaseSettings,
  corsOriginProblem,
  parseAuthzDeployConfig,
  parseAuthzSyncConfig,
  removeAuthzForeignKeys,
  removeWorkerForeignKeys,
  parseIdentityJobConfig,
  workerIdentityJobConfig,
} from './config/config.js';
export type {
  AppConfig,
  ApiDatabaseSettings,
  AuditReaderDatabaseSettings,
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
export { configureApiApp, API_PREFIX, API_PREFIX_EXCLUDE } from './http/api-app.js';
export type { ApiAppSettings } from './http/api-app.js';
export { ApiRoute, ApiValidationPipe, ResponseContractInterceptor } from './http/api-contract.js';
export type { ApiRouteContract } from './http/api-contract.js';
export { BodyLimit, DEFAULT_BODY_LIMIT_BYTES } from './http/body-limit.js';
export { assertPublicPathOpen } from './http/public-path-gate.js';
export {
  corsOptions,
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS,
  CORS_EXPOSED_HEADERS,
  CORS_MAX_AGE_SECONDS,
} from './http/cors.js';
export { ProblemExceptionFilter, problemFor } from './http/problem-filter.js';
export type { ProblemBody } from './http/problem-filter.js';
export { decodeIdCursor, encodeIdCursor, pageOf } from './http/pagination.js';
export { buildOpenApiDocument, OpenApiContractError } from './http/openapi.js';
export type { OpenApiOptions } from './http/openapi.js';
export {
  PrincipalRateLimitModule,
  TenantRateLimitModule,
  RATE_LIMIT_WINDOW_MS,
} from './http/rate-limit.js';
export type { RateLimitOptions, RateLimitSettings } from './http/rate-limit.js';
export { isTracingStarted } from './tracing/tracing.js';
export { PlatformModule } from './platform.module.js';
export * from './db/index.js';
export { AuthModule } from './auth/auth.module.js';
export type { AuthModuleOptions } from './auth/auth.module.js';
export {
  CurrentPrincipal,
  CurrentRegistrant,
  FirstSignInRoute,
  PersonRoute,
  PublicRoute,
  RegistrationRoute,
  RequireStepUp,
  ServiceRoute,
} from './auth/auth.decorators.js';
export type { StepUpOptions } from './auth/auth.decorators.js';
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
  LOGOUT_TOKEN_VERIFIER,
  LogoutTokenVerifier,
  recordLogout,
} from './auth/backchannel-logout.js';
export type { LogoutTokenVerifierOptions, VerifiedLogoutToken } from './auth/backchannel-logout.js';
export {
  IdentityJobBusyError,
  IdentityJobLock,
  IdentityJobStore,
  IdentityJobStoreError,
} from './auth/identity-jobs/identity-job-store.js';
export type {
  GrantJobTarget,
  OffboardingRequestRow,
  ProviderIdentity,
} from './auth/identity-jobs/identity-job-store.js';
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
  OffboardingRequestMissingError,
} from './auth/identity-jobs/offboarding-job.js';
export type {
  GrantJobRequest,
  OffboardingJobRequest,
} from './auth/identity-jobs/identity-job-inputs.js';
export {
  IDENTITY_JOB_ATTEMPTS,
  IDENTITY_JOB_RETRY_WINDOW_MS,
  OFFBOARDING_REPUBLISH_AFTER_MS,
  IDENTITY_JOB_EXHAUSTED_ALERTS,
  IDENTITY_JOBS,
  IDENTITY_JOBS_QUEUE,
  identityJobHandlers,
  identityJobSubscriptions,
} from './auth/identity-jobs/identity-job-handlers.js';
export type { IdentityJobRunners } from './auth/identity-jobs/identity-job-handlers.js';
export {
  purgeExpiredSessionRevocations,
  SESSION_DENYLIST_PURGE_BATCH,
} from './auth/session-retention.js';
export {
  expirePrivilegedRemovals,
  PRIVILEGED_REMOVAL_EXPIRY_BATCH,
} from './auth/privileged-removal-expiry.js';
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
  Registrant,
  ServicePrincipal,
} from './auth/principal.js';
export { loggingAlertSink } from './alerts/alerts.js';
export type { AlertSink, OperationalAlert } from './alerts/alerts.js';
export * from './outbox/index.js';
// The audit writer for module transactions (D12; Milestone 1 task 6 is the
// first module that writes its own events). Sealing stays platform-only.
export { writeAuditEvent } from './audit/index.js';
export type { AuditEventInput, AuditCategory } from './audit/index.js';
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
export type { WorkerModuleOptions } from './worker/worker.module.js';
export type { ModuleJobContext, ModuleJobs, ModuleJobSet } from './worker/module-jobs.js';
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
export { readNoticeText, NOTICE_TEXT_MAX_BYTES } from './refdata/notice-text.js';
export { fixturesAllowed } from './refdata/refdata-files.js';
export type { NoticeTextOptions } from './refdata/notice-text.js';
