import {
  TenantStatusSchema,
  type PendingLifecycleAction,
  type TenantStatus,
  type TenantStatusApproval,
} from '@ivu/contracts';

// The franchise lifecycle rules (Milestone 1 task 15; FMS-08; milestone
// Decisions 9 and 12; decision log 2026-12-21). The database is the wall:
// core.tenant_status_approval() and core.tenant_status_permission()
// (migration 20261221150000) hold the same table, and an integration test
// compares the two over every pair of statuses. This copy lets the API
// answer "which actions are possible" without a round trip and keeps the
// table readable in one place.

/** Every tenant status, in lifecycle order (data model 2.2). */
export const TENANT_STATUSES: readonly TenantStatus[] = TenantStatusSchema.options;

/** One allowed transition: how it is approved and the HQ permission it needs. */
export interface TenantStatusRule {
  readonly from: TenantStatus;
  readonly to: TenantStatus;
  readonly approval: TenantStatusApproval;
  /** Held on the HQ tenant by the requester and, for two-person changes, the approver. */
  readonly permission: string;
}

/**
 * The FMS-08 transition table: prospect → applicant → due_diligence →
 * approved → contracted → onboarding → active ⇄ suspended → expired /
 * terminated → exited, and contracted / onboarding → terminated for a
 * franchise that never goes live. Activation and ending a franchise (expiry,
 * termination, exit) need two people (Decision 9); one franchise director
 * may suspend alone, reviewed afterwards by a second (Decision 12);
 * reinstatement is two-person like activation (decision log 2026-12-21).
 * Anything not listed is refused. A franchise tenant is born `approved`
 * (core.tenant_birth_status_guard()); the earlier steps live on the
 * franchise application (task 19).
 */
export const TENANT_STATUS_TRANSITIONS: readonly TenantStatusRule[] = [
  rule('prospect', 'applicant', 'single', 'franchise.application.decide'),
  rule('applicant', 'due_diligence', 'single', 'franchise.application.decide'),
  rule('due_diligence', 'approved', 'single', 'franchise.application.decide'),
  rule('approved', 'contracted', 'single', 'franchise.agreement.approve'),
  rule('contracted', 'onboarding', 'single', 'franchise.lifecycle.activate'),
  rule('onboarding', 'active', 'two_person', 'franchise.lifecycle.activate'),
  rule('active', 'suspended', 'single_reviewed', 'franchise.lifecycle.suspend'),
  rule('suspended', 'active', 'two_person', 'franchise.lifecycle.reinstate'),
  rule('active', 'expired', 'two_person', 'franchise.lifecycle.terminate'),
  rule('suspended', 'expired', 'two_person', 'franchise.lifecycle.terminate'),
  rule('active', 'terminated', 'two_person', 'franchise.lifecycle.terminate'),
  rule('suspended', 'terminated', 'two_person', 'franchise.lifecycle.terminate'),
  // A franchise that never went live may be ended (FMS-07; owner decision
  // 2026-12-21, PR #47 d).
  rule('contracted', 'terminated', 'two_person', 'franchise.lifecycle.terminate'),
  rule('onboarding', 'terminated', 'two_person', 'franchise.lifecycle.terminate'),
  rule('expired', 'exited', 'two_person', 'franchise.lifecycle.terminate'),
  rule('terminated', 'exited', 'two_person', 'franchise.lifecycle.terminate'),
];

function rule(
  from: TenantStatus,
  to: TenantStatus,
  approval: TenantStatusApproval,
  permission: string,
): TenantStatusRule {
  return { from, to, approval, permission };
}

/** The rule of a transition, or undefined when FMS-08 does not allow it. */
export function transitionRule(from: TenantStatus, to: TenantStatus): TenantStatusRule | undefined {
  return TENANT_STATUS_TRANSITIONS.find((entry) => entry.from === from && entry.to === to);
}

/** Tenant types that follow the franchise lifecycle; HQ, regions, countries and centres do not. */
export const LIFECYCLE_TENANT_TYPES = ['franchise', 'master_franchise'] as const;

/** What admissions and SIS ask before they act for a tenant. */
export type LifecycleActivity = 'recruit' | 'enrol';

/** Why a tenant may not recruit or enrol now (the database's fixed codes). */
export type LifecycleRefusalCode =
  'core.tenant_not_found' | 'core.tenant_not_live' | 'core.tenant_suspended' | 'core.tenant_ended';

/**
 * Whether a tenant in this status may take new leads, applications and
 * offers (`recruit`) or new enrollments (`enrol`): only an active one
 * (FMS-07 "no student enrollment before go-live", FMS-08 "suspension blocks
 * new recruitment"). Existing students are never checked against the
 * status: their records and learning stay (FMS-08, REG-06, FINF-07). The
 * database function core.tenant_lifecycle_refusal() is the source of truth;
 * it also applies this rule to every franchise above the tenant.
 */
export function lifecycleRefusal(
  status: TenantStatus,
  activity: LifecycleActivity,
): LifecycleRefusalCode | null {
  // Both activities follow the same rule today; they stay separate so a
  // later policy (for example leads during onboarding) changes one only.
  void activity;
  switch (status) {
    case 'active':
      return null;
    case 'suspended':
      return 'core.tenant_suspended';
    case 'expired':
    case 'terminated':
    case 'exited':
      return 'core.tenant_ended';
    default:
      return 'core.tenant_not_live';
  }
}

/**
 * The action a pending change waits for (task 15b), from its target status:
 * a suspension waits for its review, `active` is an activation from
 * onboarding or a reinstatement from suspension, and the endings name
 * themselves. Undefined for a change that never waits for a second person.
 */
export function pendingLifecycleAction(
  from: TenantStatus,
  to: TenantStatus,
): PendingLifecycleAction | undefined {
  if (to === 'suspended') return 'suspension_review';
  if (to === 'active') {
    if (from === 'onboarding') return 'activate';
    if (from === 'suspended') return 'reinstate';
    return undefined;
  }
  if (to === 'terminated') return 'terminate';
  if (to === 'expired') return 'expire';
  if (to === 'exited') return 'exit';
  return undefined;
}
