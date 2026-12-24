import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type {
  ActivationReadiness,
  LifecycleStepRequest,
  RejectTenantStatusChangeRequest,
  ReviewSuspensionRequest,
  TenantStatus,
  TenantStatusChange,
} from '@ivu/contracts';
import { withTransactionContext, type Database } from '../../../../platform/index.js';
import {
  approveTenantStatusChange,
  readTenantStatusChange,
  rejectTenantStatusChange,
  requestTenantStatusChange,
  reviewTenantSuspension,
  type LifecycleOutcome,
} from '../../../tenancy/index.js';
import {
  countryBlocker,
  franchiseBlockers,
  hqContext,
  isUuid,
  onboardingProblem,
  tenantStatusOf,
  type OnboardingCaller,
  type OnboardingWrite,
} from './onboarding-common.js';
import { exitBlockers } from '../../exit/application/exit.js';
import { agreementLapsed } from '../../renewal/application/renewal.js';
import { assertEveryStaffTrained } from './onboarding-checklist.js';

// The franchise lifecycle routes (Milestone 1 task 21; SRS FMS-07, FMS-08,
// §27 `POST /v1/franchises/{id}/activate` and FranchiseActivated,
// FranchiseSuspended; milestone Decisions 9 and 12). The steps are task
// 15's database functions (core.set_tenant_status() and its approval
// functions, through the tenancy module): they check the transition, the
// caller's HQ permission and the two-person rules, and write the status
// history, the audit and the outbox events. Since this task a trigger on
// the change rows refuses contracting without a signed agreement and
// activation while a franchise precondition is missing or its approver
// prepared part of the onboarding (migration 20261223100400). The country's
// launch approval (REG-01) is checked here from compliance before the
// activation request and before its approval, each read in its own
// transaction (D9); the enrollment gate checks it again on every sale.

/** The lifecycle action a route names; a change of another kind answers 404. */
export type LifecycleAction =
  'activate' | 'reinstate' | 'terminate' | 'suspend' | 'expire' | 'exit';

const ACTION_TARGETS: Readonly<
  Record<LifecycleAction, { readonly to: TenantStatus; readonly from: readonly TenantStatus[] }>
> = {
  activate: { to: 'active', from: ['onboarding'] },
  reinstate: { to: 'active', from: ['suspended'] },
  terminate: { to: 'terminated', from: ['contracted', 'onboarding', 'active', 'suspended'] },
  suspend: { to: 'suspended', from: ['active'] },
  // FMS-08 `expired` (Milestone 1 task 50): only once the agreement lapsed.
  expire: { to: 'expired', from: ['active', 'suspended'] },
  // FMS-10 exit (Milestone 1 task 51): only once the exit case is done.
  exit: { to: 'exited', from: ['terminated', 'expired'] },
};

async function step(
  db: Database,
  write: OnboardingWrite,
  from: readonly TenantStatus[],
  toStatus: TenantStatus,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  // A route asks only for its own transition (security review): `reinstate`
  // never becomes an activation of a franchise in onboarding.
  const status = await tenantStatusOf(db, hqContext(write.caller, write.tenantId), write.tenantId);
  if (!(from as readonly string[]).includes(status)) {
    throw new ConflictException({ code: 'franchise.lifecycle_status_invalid' });
  }
  try {
    return await requestTenantStatusChange(db, {
      caller: write.caller,
      tenantId: write.tenantId,
      idempotency: write.idempotency,
      body: {
        toStatus,
        reasonCode: body.reasonCode,
        ...(body.reason === undefined ? {} : { reason: body.reason }),
      },
    });
  } catch (error) {
    throw onboardingProblem(error);
  }
}

/** Refuses unless the franchise's country may launch (REG-01). */
async function assertCountryApproved(db: Database, write: OnboardingWrite): Promise<void> {
  const blocker = await countryBlocker(db, hqContext(write.caller, write.tenantId), write.tenantId);
  if (blocker !== null) throw new ConflictException({ code: blocker });
}

/** `approved -> contracted`: needs a current signed agreement (FMS-06). */
export function contractFranchise(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  return step(db, write, ['approved'], 'contracted', body);
}

/** `contracted -> onboarding`: the checklist opens (FMS-07). */
export function startOnboarding(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  return step(db, write, ['contracted'], 'onboarding', body);
}

/**
 * Requests activation (`onboarding -> active`), which a second HQ person
 * approves (Decision 9): refused while the country is not approved or any
 * franchise precondition is missing.
 */
export async function requestActivation(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  await assertCountryApproved(db, write);
  await assertEveryStaffTrained(
    db,
    hqContext(write.caller, write.tenantId),
    write.tenantId,
    'franchise.activation_checklist_incomplete',
  );
  return step(db, write, ACTION_TARGETS.activate.from, 'active', body);
}

/** Suspends an active franchise; a second HQ person reviews it afterwards (Decision 12). */
export function suspendFranchise(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  return step(db, write, ACTION_TARGETS.suspend.from, 'suspended', body);
}

/** Requests reinstatement of a suspended franchise (two people, PR #47 (c)). */
export async function requestReinstatement(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  const status = await tenantStatusOf(db, hqContext(write.caller, write.tenantId), write.tenantId);
  if (!(ACTION_TARGETS.reinstate.from as readonly string[]).includes(status)) {
    throw new ConflictException({ code: 'franchise.lifecycle_status_invalid' });
  }
  // REG-01: a country that may no longer launch reinstates no franchise
  // (push security review of PR #92).
  await assertCountryApproved(db, write);
  await assertNoBlockers(db, write, 'reinstate', write.caller.personId, null);
  return step(db, write, ACTION_TARGETS.reinstate.from, 'active', body);
}

/**
 * Refuses with the first missing precondition the database would raise
 * (franchise.lifecycle_blockers()), so the service answers before the
 * trigger does; the trigger stays the wall.
 */
async function assertNoBlockers(
  db: Database,
  write: OnboardingWrite,
  toStatus: 'reinstate',
  requesterId: string,
  approverId: string | null,
): Promise<void> {
  const blockers = await franchiseBlockers(
    db,
    hqContext(write.caller, write.tenantId),
    write.tenantId,
    toStatus,
    requesterId,
    approverId,
  );
  const first = blockers[0];
  if (first === undefined) return;
  throw first === 'franchise.activation_approver_is_preparer'
    ? new ForbiddenException({ code: first })
    : new ConflictException({ code: first });
}

/** Requests termination (two people; also of a franchise that never went live, PR #47 (d)). */
export function requestTermination(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  return step(db, write, ACTION_TARGETS.terminate.from, 'terminated', body);
}

/**
 * Requests expiry (`active` or `suspended` -> `expired`, two people, FMS-08)
 * once the franchise's agreement has lapsed without a renewal (FMS-10,
 * Milestone 1 task 50): the database refuses it otherwise too (migration
 * 20261228900300). Expiry stops new recruitment and enrolment only; every
 * student keeps their access, record and learning (FMS-08, REG-06).
 */
export async function requestExpiry(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  await assertAgreementLapsed(db, write);
  return step(db, write, ACTION_TARGETS.expire.from, 'expired', body);
}

/**
 * Requests the exit (`terminated` or `expired` -> `exited`), which a second
 * HQ person approves (Decision 9): refused while the exit case lists a
 * blocker (task 51); the database checks the same again (20261230500400).
 */
export async function requestExit(
  db: Database,
  write: OnboardingWrite,
  body: LifecycleStepRequest,
): Promise<LifecycleOutcome> {
  await assertExitComplete(db, write);
  return step(db, write, ACTION_TARGETS.exit.from, 'exited', body);
}

/** Refuses with the first blocker of the exit case (task 51). */
async function assertExitComplete(db: Database, write: OnboardingWrite): Promise<void> {
  const blockers = await exitBlockers(db, hqContext(write.caller, write.tenantId), write.tenantId);
  if (blockers.length > 0) throw new ConflictException({ code: blockers[0] });
}

/** Refuses unless the franchise's current agreement version has expired (task 50). */
async function assertAgreementLapsed(db: Database, write: OnboardingWrite): Promise<void> {
  const lapsed = await agreementLapsed(db, hqContext(write.caller, write.tenantId), write.tenantId);
  if (!lapsed) throw new ConflictException({ code: 'franchise.agreement_not_lapsed' });
}

/** The change if it is of the route's action and tenant, else 404 (PG-8). */
async function changeOfAction(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
  changeId: string,
  action: LifecycleAction,
): Promise<TenantStatusChange> {
  const context = hqContext(caller, tenantId);
  if (!isUuid(changeId)) throw new NotFoundException();
  const change = await withTransactionContext(db, context, (tx) =>
    readTenantStatusChange(tx, tenantId, changeId),
  );
  const target = ACTION_TARGETS[action];
  if (
    change === undefined ||
    change.toStatus !== target.to ||
    !target.from.includes(change.fromStatus)
  ) {
    throw new NotFoundException();
  }
  return change;
}

/** One lifecycle change of the route's action, or 404. */
export function readLifecycleChange(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
  changeId: string,
  action: LifecycleAction,
): Promise<TenantStatusChange> {
  return changeOfAction(db, caller, tenantId, changeId, action);
}

/**
 * Applies a pending activation, reinstatement, termination or expiry as its
 * second person. For activation the country is checked again first, for
 * expiry the agreement's lapse (task 50); the database
 * checks the franchise preconditions and four eyes as it applies.
 */
export async function approveLifecycleChange(
  db: Database,
  write: OnboardingWrite,
  changeId: string,
  action: Exclude<LifecycleAction, 'suspend'>,
): Promise<LifecycleOutcome> {
  const change = await changeOfAction(db, write.caller, write.tenantId, changeId, action);
  if (action === 'reinstate') {
    await assertCountryApproved(db, write);
    // Separation of duties over the current plan (commit security review).
    await assertNoBlockers(db, write, 'reinstate', change.requestedBy, write.caller.personId);
  }
  if (action === 'expire') await assertAgreementLapsed(db, write);
  if (action === 'exit') await assertExitComplete(db, write);
  if (action === 'activate') {
    await assertCountryApproved(db, write);
    await assertEveryStaffTrained(
      db,
      hqContext(write.caller, write.tenantId),
      write.tenantId,
      'franchise.activation_checklist_incomplete',
    );
  }
  try {
    return await approveTenantStatusChange(db, { ...write, changeId });
  } catch (error) {
    throw onboardingProblem(error);
  }
}

/** Closes a pending activation, reinstatement, termination or expiry; the requester may withdraw. */
export async function rejectLifecycleChange(
  db: Database,
  write: OnboardingWrite,
  changeId: string,
  action: Exclude<LifecycleAction, 'suspend'>,
  body: RejectTenantStatusChangeRequest,
): Promise<LifecycleOutcome> {
  await changeOfAction(db, write.caller, write.tenantId, changeId, action);
  try {
    return await rejectTenantStatusChange(db, { ...write, changeId, body });
  } catch (error) {
    throw onboardingProblem(error);
  }
}

/** The second HQ person's review of a suspension (Decision 12). */
export async function reviewSuspension(
  db: Database,
  write: OnboardingWrite,
  changeId: string,
  body: ReviewSuspensionRequest,
): Promise<LifecycleOutcome> {
  await changeOfAction(db, write.caller, write.tenantId, changeId, 'suspend');
  try {
    return await reviewTenantSuspension(db, { ...write, changeId, body });
  } catch (error) {
    throw onboardingProblem(error);
  }
}

/**
 * What contracting and activation still need, with the caller as the
 * requester: the agreement for contracting; the country, the agreement,
 * due diligence, the checklist, a verified domain and the funded teach-out
 * plan for activation.
 */
export async function readActivationReadiness(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<ActivationReadiness> {
  const context = hqContext(caller, tenantId);
  const tenantStatus = await tenantStatusOf(db, context, tenantId);
  const country = await countryBlocker(db, context, tenantId);
  const activation = await franchiseBlockers(
    db,
    context,
    tenantId,
    'active',
    caller.personId,
    null,
  );
  return {
    tenantId,
    tenantStatus,
    contractBlockers: await franchiseBlockers(
      db,
      context,
      tenantId,
      'contracted',
      caller.personId,
      null,
    ),
    activationBlockers: country === null ? activation : [country, ...activation],
  };
}
