import {
  drillWorld,
  liveFranchise,
  type DrillFranchise,
  type DrillWorld,
} from './testing/drill-world.js';
import { enrollmentsServedByHq, expectStudentsKeepAccess } from './testing/drill-checks.js';
import { issuedInvoice, openBook, openCheckout } from './testing/drill-book.js';
import { terminateFranchise } from './testing/drill-phases.js';

// Closure drill, phase 1 (Milestone 1 task 53; SRS REG-06, HEF-12, FMS-10;
// drill record docs/runbooks/franchise-closure.md): a live franchise with a
// centre, staff and two students is ended by two people. Every student
// keeps their record, study and sign-in; the franchise still takes a
// payment while it exits; HQ serves the students throughout. Everything is
// fake. scratch_drill_termination is used only by this file.

describe('closure drill: termination (M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;
  let invoice: string;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_termination');
    drill = await liveFranchise(world);
    const book = await openBook(world, drill.franchise);
    invoice = await issuedInvoice(world, book, drill.students[0]!);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('keeps the record and sign-in of every student from live to terminated', async () => {
    await expectStudentsKeepAccess(world, drill);
    await terminateFranchise(world, drill);
    await expectStudentsKeepAccess(world, drill);
    // HQ serves the students throughout (its staff inherit down to the
    // franchise until the teach-out links take over).
    expect(await enrollmentsServedByHq(world, drill)).toBe(drill.students.length);
  });

  it('still takes a payment from a student while the franchise exits', async () => {
    expect(await openCheckout(world, drill.students[0]!, invoice)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
