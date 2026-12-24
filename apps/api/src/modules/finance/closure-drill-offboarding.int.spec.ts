import { readOffboarding, disableOffboardingIntegrations } from '../tenancy/index.js';
import {
  callerOf,
  drillWorld,
  liveFranchise,
  writeOf,
  type DrillFranchise,
  type DrillWorld,
} from './testing/drill-world.js';
import {
  enrollmentsServedByHq,
  expectStaffAccessEnded,
  expectStudentsKeepAccess,
} from './testing/drill-checks.js';
import { openBook } from './testing/drill-book.js';
import {
  exitFranchise,
  finishOffboarding,
  runExitCase,
  startOffboarding,
  terminateFranchise,
} from './testing/drill-phases.js';

// Closure drill, phase 3 (Milestone 1 task 53; SRS TEN-09, REG-06,
// HEF-12): after the exit, HQ offboards the franchise: identities, domains,
// payment accounts and local copies, then an independent security auditor
// closes the checklist. Every student keeps their record, study and
// sign-in under HQ; the franchise's people have no access at all.
// Everything is fake. scratch_drill_offboarding is used only by this file.

describe('closure drill: offboarding (M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_offboarding');
    drill = await liveFranchise(world);
    await openBook(world, drill.franchise);
    await terminateFranchise(world, drill);
    await runExitCase(world, drill);
    await exitFranchise(world, drill);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('offboards the exited franchise and closes the checklist by an independent review', async () => {
    await startOffboarding(world, drill);
    await disableOffboardingIntegrations(
      world.api.writer,
      await writeOf(world, world.people.networkAdmin, drill.franchise),
    );
    await finishOffboarding(world, drill);
    const checklist = await readOffboarding(
      world.api.writer,
      await callerOf(world, world.people.auditor),
      drill.franchise,
    );
    expect(checklist).toMatchObject({
      status: 'closed',
      reviewedBy: world.people.auditor.personId,
    });
  });

  it('leaves every student with their record and sign-in under HQ, and no franchise access', async () => {
    await expectStudentsKeepAccess(world, drill);
    expect(await enrollmentsServedByHq(world, drill)).toBe(drill.students.length);
    await expectStaffAccessEnded(world, drill);
  });
});
