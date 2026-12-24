import { disableOffboardingIntegrations } from '../tenancy/index.js';
import { failureOf } from '../../platform/db/testing/identity-fixtures.js';
import {
  drillWorld,
  liveFranchise,
  writeOf,
  type DrillFranchise,
  type DrillWorld,
} from './testing/drill-world.js';
import { problemOf } from './testing/drill-checks.js';
import {
  expireCheckout,
  issuedInvoice,
  openBook,
  openCheckout,
  type DrillBook,
} from './testing/drill-book.js';
import {
  exitFranchise,
  runExitCase,
  startOffboarding,
  terminateFranchise,
} from './testing/drill-phases.js';

// Closure drill, payments (Milestone 1 tasks 52 and 53; task 31 payment
// data; AGENTS.md "Money is exact"): a checkout opened while the franchise
// exits blocks the offboarding's payment-account step until the provider
// closes it, so no captured payment can land on a disabled account; and no
// checkout opens once the franchise has exited. Everything is fake.
// scratch_drill_payments is used only by this file.

describe('closure drill: payments at exit (M1-52, M1-53)', () => {
  let world: DrillWorld;
  let drill: DrillFranchise;
  let book: DrillBook;
  let invoice: string;
  let laterInvoice: string;
  let openSession: string;

  beforeAll(async () => {
    world = await drillWorld('scratch_drill_payments');
    drill = await liveFranchise(world);
    book = await openBook(world, drill.franchise);
    invoice = await issuedInvoice(world, book, drill.students[0]!);
    laterInvoice = await issuedInvoice(world, book, drill.students[0]!);
    await terminateFranchise(world, drill);
    openSession = await openCheckout(world, drill.students[0]!, invoice);
    await runExitCase(world, drill);
    await exitFranchise(world, drill);
  }, 240_000);

  afterAll(async () => {
    await Promise.all([world?.api.close(), world?.worker.close()]);
  });

  it('opens no checkout once the franchise has exited', async () => {
    // A new checkout (another invoice): the open one stays the provider's.
    const refused = await failureOf(openCheckout(world, drill.students[0]!, laterInvoice));
    expect(refused.message).toContain('core.tenant_ended');
  });

  it('keeps the payment accounts on while a checkout is open, then disables them', async () => {
    await startOffboarding(world, drill);
    const write = () => writeOf(world, world.people.networkAdmin, drill.franchise);
    expect(
      await problemOf(disableOffboardingIntegrations(world.api.writer, await write())),
    ).toEqual({ status: 409, code: 'core.offboarding_payments_open' });
    expect(await expireCheckout(world, book, openSession)).toBe('session_closed');
    const done = await disableOffboardingIntegrations(world.api.writer, await write());
    expect(done.body.changed).toBe(1);
  });
});
