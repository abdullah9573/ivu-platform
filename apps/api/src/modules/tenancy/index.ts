// Public entry point of the tenancy module (Milestone 0 task 14): the tenant
// API (POST /v1/tenants, GET /v1/tenants/{id}, GET /v1/tenants), and the
// franchise lifecycle rules (Milestone 1 task 15) that the lifecycle
// endpoints (task 21), admissions and SIS call. Other code imports it only
// through this file (ADR-009).
export { TenancyModule } from './tenancy.module.js';
export type { TenancyModuleOptions } from './tenancy.module.js';
// The tenant's country, for country-specific reference data (Milestone 1 task 23).
// Its lifecycle status, for the onboarding steps (Milestone 1 task 21).
// Who asked for its pending status change, for the evidence reads (task 6b).
export {
  readPendingChangeRequester,
  readTenantCountry,
  readTenantProfile,
  readTenantStatus,
} from './tenants/application/tenant-country.js';
export type { TenantProfile } from './tenants/application/tenant-country.js';
export {
  LIFECYCLE_TENANT_TYPES,
  TENANT_STATUSES,
  TENANT_STATUS_TRANSITIONS,
  lifecycleRefusal,
  transitionRule,
} from './lifecycle/domain/tenant-lifecycle.js';
export type {
  LifecycleActivity,
  LifecycleRefusalCode,
  TenantStatusRule,
} from './lifecycle/domain/tenant-lifecycle.js';
export {
  TenantLifecycleRefusedError,
  approveTenantStatusChange,
  assertTenantMayEnrol,
  centreCountryCode,
  assertTenantMayRecruit,
  governingFranchiseId,
  lifecycleProblem,
  readTenantStatusChange,
  rejectTenantStatusChange,
  requestTenantStatusChange,
  reviewTenantSuspension,
  tenantCountryCode,
  tenantLifecycleDecision,
} from './lifecycle/application/tenant-lifecycle.js';
export type {
  LifecycleCaller,
  LifecycleDecision,
  LifecycleOutcome,
  LifecycleWrite,
} from './lifecycle/application/tenant-lifecycle.js';
// The pending lifecycle change list for HQ approvers (Milestone 1 task 15b).
export { listPendingLifecycleChanges } from './lifecycle/application/pending-changes.js';
export { pendingLifecycleAction } from './lifecycle/domain/tenant-lifecycle.js';
// The suspension review alert of the worker (Milestone 1 task 21, PR #47 (e)).
export {
  SUSPENSION_REVIEW_PERIOD,
  alertOnOverdueSuspensionReviews,
} from './lifecycle/application/suspension-reviews.js';
// Franchise tenants from approved applications (Milestone 1 task 19).
export {
  FranchiseTenantRefusedError,
  createFranchiseTenant,
  isKnownTimezone,
} from './tenants/application/franchise-tenants.js';
// Tenant offboarding of an exited franchise (Milestone 1 task 52, TEN-09).
export {
  createOffboardingExportLink,
  downloadOffboardingExport,
} from './offboarding/application/export-recipient.js';
export type { RecipientCaller } from './offboarding/application/export-recipient.js';
export { deleteOffboardingLocalCopies } from './offboarding/application/local-copies.js';
export type {
  OffboardingCaller,
  OffboardingOutcome,
  OffboardingWrite,
} from './offboarding/application/offboarding-access.js';
export { readOffboarding } from './offboarding/application/offboarding-checklist.js';
export {
  readOffboardingExportDetails,
  releaseOffboardingExport,
  requestOffboardingExport,
} from './offboarding/application/offboarding-export.js';
export {
  openOffboarding,
  reviewOffboarding,
  submitOffboarding,
} from './offboarding/application/offboarding-lifecycle.js';
export {
  checkOffboardingIdentities,
  disableOffboardingIntegrations,
  revokeOffboardingDomains,
} from './offboarding/application/offboarding-steps.js';
