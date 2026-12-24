import {
  drillWorld,
  liveFranchise,
  type DrillFranchise,
  type DrillWorld,
} from './testing/drill-world.js';
import {
  enrollmentsServedByHqAlone,
  expectStaffAccessHeld,
  expectStudentsKeepAccess,
} from './testing/drill-checks.js';
import { issuedInvoice, openBook, payInvoice, type DrillBook } from './testing/drill-book.js';
import { terminateFranchise } from './testing/drill-phases.js';

// Closure drill, phase 1 (Milestone 1 task 53; SRS REG-06, HEF-12, FMS-10;
// drill record docs/runbooks/franchise-closure.md): a live franchise with a
// centre, staff and two students (one with a course enrollment) is ended by
// two people. Every student keeps their record, enrollments and sign-in;
// the franchise's people keep working through the exit; the franchise still
// takes a payment while it exits. Each check reads the state the setup left,
// so the tests run in any order. Everything is fake.
// scratch_drill_termination is used only by this file.

describe('closure drill: termination (M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;
  let book: DrillBook;
  let invoice: string;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_termination');
    drill = await liveFranchise(world);
    book = await openBook(world, drill.franchise);
    invoice = await issuedInvoice(world, book, drill.students[0]!);
    await expectStudentsKeepAccess(world, drill);
    await terminateFranchise(world, drill);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('keeps the record, enrollments and sign-in of every student once terminated', async () => {
    await expectStudentsKeepAccess(world, drill);
    // Before the teach-out, HQ alone in scope does not reach them yet.
    expect(await enrollmentsServedByHqAlone(world, drill)).toBe(0);
  });

  it('keeps the franchise staff working until the exit case', async () => {
    await expectStaffAccessHeld(world, drill);
  });

  it('still takes a payment from a student while the franchise exits', async () => {
    expect(await payInvoice(world, book, drill.students[0]!, invoice)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
