import { requestExit } from '../franchise/index.js';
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
  problemOf,
  teachOutLinksToHq,
} from './testing/drill-checks.js';
import {
  FEE_MINOR,
  drillNow,
  drillProvider,
  issuedInvoice,
  openBook,
  payInvoice,
} from './testing/drill-book.js';
import { exitFranchise, runExitCase, terminateFranchise } from './testing/drill-phases.js';
import { readExitRefundObligations } from './refunds/application/exit-obligations.js';
import { decideRefund, requestRefund } from './refunds/application/refunds.js';

// Closure drill, phase 2 (Milestone 1 task 53; SRS REG-06, HEF-12, FMS-10
// "exit simulation preserves grades, learning access, records and refund
// obligations"): after the termination, the exit case moves every student
// to HQ and ends every franchise person's access; the exit waits until the
// refund obligation of the franchise book is met (task 54, franchise
// closed: everything paid back), then two people complete it. Every
// student keeps their record, study and sign-in throughout, and HQ serves
// them from the teach-out on. Everything is fake. scratch_drill_exit is
// used only by this file.

describe('closure drill: exit and teach-out (M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;
  let refundId: string;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_exit');
    drill = await liveFranchise(world);
    const book = await openBook(world, drill.franchise);
    const student = drill.students[0]!;
    const payment = await payInvoice(
      world,
      book,
      student,
      await issuedInvoice(world, book, student),
    );
    await terminateFranchise(world, drill);
    const refund = await requestRefund(
      world.api.writer,
      await writeOf(world, drill.officer, drill.franchise),
      payment,
      { amountMinor: FEE_MINOR, reasonCode: 'franchise_closed' },
    );
    refundId = refund.refund.id;
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('moves every student to HQ and ends the access of every franchise person', async () => {
    expect(await teachOutLinksToHq(world, drill)).toBe(0);
    await runExitCase(world, drill);
    expect(await teachOutLinksToHq(world, drill)).toBe(drill.students.length);
    await expectStaffAccessEnded(world, drill);
    expect(await enrollmentsServedByHq(world, drill)).toBe(drill.students.length);
    await expectStudentsKeepAccess(world, drill);
  });

  it('waits for the refund obligation, which HQ finance meets', async () => {
    const write = await writeOf(world, world.people.directorA, drill.franchise);
    expect(await problemOf(requestExit(world.api.writer, write, { reasonCode: 'exit' }))).toEqual({
      status: 409,
      code: 'franchise.exit_refunds_open',
    });
    const approver = world.people.hqFinanceApprover;
    await decideRefund(
      world.api.writer,
      drillProvider,
      await writeOf(world, approver, drill.franchise),
      refundId,
      'approve',
      drillNow,
    );
    const caller = await callerOf(world, approver);
    const obligations = await readExitRefundObligations(
      world.api.writer,
      { tenantIds: caller.tenantIds, personId: approver.personId, scopeAll: false },
      drill.franchise,
    );
    expect(obligations).toMatchObject({ refundsInFlight: 0, payments: [] });
  });

  it('exits by two people while every student keeps access under HQ', async () => {
    await exitFranchise(world, drill);
    await expectStudentsKeepAccess(world, drill);
    expect(await enrollmentsServedByHq(world, drill)).toBe(drill.students.length);
  });
});
