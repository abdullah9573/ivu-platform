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
  enrollmentsServedByHqAlone,
  expectStaffAccessEnded,
  expectStaffAccessHeld,
  expectStudentsKeepAccess,
  franchiseLinks,
  problemOf,
  registrarHistory,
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
// to HQ (teach-out links; the franchise links close) and ends every
// franchise person's access and sessions; the exit waits until the refund
// obligation of the franchise book is met (task 54, franchise closed:
// everything paid back), then two people complete it. The setup runs the
// exit case and checks the state before it, so the tests run in any order.
// Everything is fake. scratch_drill_exit is used only by this file.

describe('closure drill: exit and teach-out (M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;
  let refundId: string;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_exit');
    drill = await liveFranchise(world);
    const book = await openBook(world, drill.franchise);
    const student = drill.students[0]!;
    const invoice = await issuedInvoice(world, book, student);
    const payment = await payInvoice(world, book, student, invoice);
    await terminateFranchise(world, drill);
    const write = await writeOf(world, drill.officer, drill.franchise);
    const body = { amountMinor: FEE_MINOR, reasonCode: 'franchise_closed' } as const;
    refundId = (await requestRefund(world.api.writer, write, payment, body)).refund.id;
    // The state before the exit case.
    await expectStaffAccessHeld(world, drill);
    expect(await teachOutLinksToHq(world, drill)).toBe(0);
    expect(await franchiseLinks(world, drill)).toBe(drill.students.length);
    expect(await enrollmentsServedByHqAlone(world, drill)).toBe(0);
    await runExitCase(world, drill);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('moves every student to HQ, while HQ keeps their whole academic record', async () => {
    expect(await teachOutLinksToHq(world, drill)).toBe(drill.students.length);
    expect(await franchiseLinks(world, drill)).toBe(0);
    expect(await enrollmentsServedByHqAlone(world, drill)).toBe(drill.students.length);
    // HQ keeps the academic record at every phase (FMS-09); the teach-out
    // itself is proven by the links and the HQ-alone read above.
    for (const [index, student] of drill.students.entries()) {
      const history = await registrarHistory(world, student);
      expect(history).toMatchObject({ programs: ['active'], courses: drill.courses[index] });
    }
    await expectStudentsKeepAccess(world, drill);
  });

  it('ends the access and sessions of every franchise person', async () => {
    await expectStaffAccessEnded(world, drill);
  });

  it('exits by two people only once HQ finance has met the refund obligation', async () => {
    const approver = world.people.hqFinanceApprover;
    const caller = await callerOf(world, approver);
    const context = { tenantIds: caller.tenantIds, personId: approver.personId, scopeAll: false };
    const before = await readExitRefundObligations(world.api.writer, context, drill.franchise);
    expect(before.refundsInFlight).toBe(1);
    const exitWrite = await writeOf(world, world.people.directorA, drill.franchise);
    expect(
      await problemOf(requestExit(world.api.writer, exitWrite, { reasonCode: 'exit' })),
    ).toEqual({ status: 409, code: 'franchise.exit_refunds_open' });
    const decision = await decideRefund(
      world.api.writer,
      drillProvider,
      await writeOf(world, approver, drill.franchise),
      refundId,
      'approve',
      drillNow,
    );
    expect(decision.refund).toMatchObject({ status: 'succeeded', amountMinor: FEE_MINOR });
    const after = await readExitRefundObligations(world.api.writer, context, drill.franchise);
    expect(after).toMatchObject({ refundsInFlight: 0, payments: [] });
    await exitFranchise(world, drill);
    await expectStudentsKeepAccess(world, drill);
    expect(await enrollmentsServedByHqAlone(world, drill)).toBe(drill.students.length);
  });
});
