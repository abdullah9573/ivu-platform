import { expect } from 'vitest';
import { failureOf } from '../../../platform/db/testing/identity-fixtures.js';
import {
  moveExitStudents,
  openExitCase,
  removeExitAccess,
  requestExit,
} from '../../franchise/index.js';
import {
  checkOffboardingIdentities,
  deleteOffboardingLocalCopies,
  openOffboarding,
  reviewOffboarding,
  revokeOffboardingDomains,
  submitOffboarding,
} from '../../tenancy/index.js';
import {
  approveChange,
  setStatus,
  statusOf,
  writeOf,
  type DrillFranchise,
  type DrillWorld,
} from './drill-world.js';

// The phases of the closure drill (Milestone 1 task 53), each through the
// functions the routes call: the two-person termination (task 15), the exit
// case and teach-out to HQ (task 51), the two-person exit (tasks 15, 51) and
// the offboarding with its independent review (task 52). The payment-account
// step of the offboarding is left to the caller, which drives the provider.

/** Ends the franchise by two people; one person alone is refused (Decisions 9). */
export async function terminateFranchise(world: DrillWorld, drill: DrillFranchise): Promise<void> {
  const { directorA, directorB } = world.people;
  const termination = await setStatus(world, directorA, drill.franchise, 'terminated');
  expect((await failureOf(approveChange(world, directorA, termination))).message).toContain(
    'core.tenant_change_same_person',
  );
  await approveChange(world, directorB, termination);
  expect(await statusOf(world, drill.franchise)).toBe('terminated');
}

/**
 * Works the exit case: the teach-out plan becomes active, every franchise
 * person loses access and every student moves to HQ (FMS-10, HEF-12).
 */
export async function runExitCase(world: DrillWorld, drill: DrillFranchise): Promise<void> {
  const { directorA } = world.people;
  await openExitCase(world.api.writer, await writeOf(world, directorA, drill.franchise));
  await removeExitAccess(world.api.writer, await writeOf(world, directorA, drill.franchise));
  await moveExitStudents(world.api.writer, await writeOf(world, directorA, drill.franchise));
}

/** The two-person exit (one person alone is refused), allowed only once the exit case is done. */
export async function exitFranchise(world: DrillWorld, drill: DrillFranchise): Promise<void> {
  const { directorA, directorB } = world.people;
  const exit = await requestExit(
    world.api.writer,
    await writeOf(world, directorA, drill.franchise),
    { reasonCode: 'exit' },
  );
  expect((await failureOf(approveChange(world, directorA, exit.change.id))).message).toContain(
    'core.tenant_change_same_person',
  );
  await approveChange(world, directorB, exit.change.id);
  expect(await statusOf(world, drill.franchise)).toBe('exited');
}

/** The first offboarding steps: open, identities and domains (task 52). */
export async function startOffboarding(world: DrillWorld, drill: DrillFranchise): Promise<void> {
  const { networkAdmin } = world.people;
  await openOffboarding(world.api.writer, await writeOf(world, networkAdmin, drill.franchise));
  await checkOffboardingIdentities(
    world.api.writer,
    await writeOf(world, networkAdmin, drill.franchise),
  );
  await revokeOffboardingDomains(
    world.api.writer,
    await writeOf(world, networkAdmin, drill.franchise),
  );
}

/** The last offboarding steps: local copies, submit and the independent review. */
export async function finishOffboarding(world: DrillWorld, drill: DrillFranchise): Promise<void> {
  const { networkAdmin, auditor } = world.people;
  await deleteOffboardingLocalCopies(
    world.api.writer,
    world.keyStore,
    await writeOf(world, networkAdmin, drill.franchise),
  );
  await submitOffboarding(world.api.writer, await writeOf(world, networkAdmin, drill.franchise));
  await reviewOffboarding(world.api.writer, await writeOf(world, auditor, drill.franchise));
}
