import { disableOffboardingIntegrations, readOffboarding } from '../tenancy/index.js';
import {
  callerOf,
  drillWorld,
  liveFranchise,
  writeOf,
  type DrillFranchise,
  type DrillWorld,
} from './testing/drill-world.js';
import {
  enrollmentsServedByHqAlone,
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
// HEF-12): after the exit, HQ offboards the franchise (identities, domains,
// payment accounts and local copies) and an independent security auditor
// closes the checklist. The setup runs the whole closure; the tests read the
// state it left, so they run in any order. Everything is fake.
// scratch_drill_offboarding is used only by this file.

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
    await startOffboarding(world, drill);
    await disableOffboardingIntegrations(
      world.api.writer,
      await writeOf(world, world.people.networkAdmin, drill.franchise),
    );
    await finishOffboarding(world, drill);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('closes the checklist by an independent review', async () => {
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

  it('leaves every student with their record, enrollments and sign-in under HQ', async () => {
    await expectStudentsKeepAccess(world, drill);
    expect(await enrollmentsServedByHqAlone(world, drill)).toBe(drill.students.length);
  });

  it('leaves no franchise person with access or a session', async () => {
    await expectStaffAccessEnded(world, drill);
  });
});
