import { randomUUID } from 'node:crypto';
import { meetPaidDeposits } from './modules/admissions/index.js';
import {
  acceptOffer,
  confirmIdentity,
  evaluateEligibility,
  issueOffer,
  registerApplicant,
  submittedApplication,
  type PilotApplicant,
  type PilotApplication,
} from './testing/cms-pilot/pilot-admissions.js';
import { startPilotApp, type PilotApp } from './testing/cms-pilot/pilot-app.js';
import {
  DEPOSIT_MINOR,
  approvedDeposit,
  counsellorOffer,
  draftDepositInvoice,
  issueDraft,
  openHqBook,
} from './testing/cms-pilot/pilot-deposit.js';
import {
  deliverWebhook,
  openCheckout,
  paymentEvent,
  type PilotBook,
} from './testing/cms-pilot/pilot-finance.js';
import { call, staffToken } from './testing/cms-pilot/pilot-people.js';
import { pilotWorld, type PilotWorld } from './testing/cms-pilot/pilot-world.js';

// The deposit offer condition over the API (Milestone 2 task 5; Q-8,
// Decisions 55; CMS-ADM-04, CMS-FIN-01, CMS-FIN-02). Off by default: an
// intake asks for a deposit only once HQ's approved fee version holds a
// deposit item for it; its offers then carry the `deposit` condition, which
// no counsellor can decide; HQ bills the applicant a deposit invoice; the
// applicant pays by hosted checkout; the worker meets the condition once,
// however often the webhook is replayed. The tests run in order and share
// the journey.

const DB = 'scratch_cms_pilot_deposit';

let pilot: PilotApp;
let world: PilotWorld;
let book: PilotBook;
let fees: { versionId: string; depositItemId: string };
let applicant: PilotApplicant;
let application: PilotApplication;
let conditionId: string;

/** An applicant up to an issued offer. */
async function offeredApplicant(
  label: string,
): Promise<{ applicant: PilotApplicant; application: PilotApplication; offerId: string }> {
  const person = await registerApplicant(pilot, label);
  const app = await submittedApplication(pilot, world, person);
  await evaluateEligibility(pilot, world, app);
  await confirmIdentity(pilot, world.hq.admissionsOfficer, app);
  const offerId = await issueOffer(pilot, world, app);
  return { applicant: person, application: app, offerId };
}

/** The deposit condition's status and method, as the counsellor reads them. */
async function depositCondition(): Promise<{ status: string; method: string | null }> {
  const offer = await counsellorOffer(pilot, world, application);
  const condition = offer.conditions.find((candidate) => candidate.id === conditionId)!;
  return { status: condition.status, method: condition.method };
}

describe('CMS pilot journey: the deposit offer condition (M2-5)', () => {
  beforeAll(async () => {
    pilot = await startPilotApp(DB);
    world = await pilotWorld(pilot);
    book = await openHqBook(pilot);
  }, 300_000);

  afterAll(async () => {
    await pilot?.close();
  });

  it('changes nothing while the intake asks for no deposit (the default)', async () => {
    const offered = await offeredApplicant('deposit-off');
    const offer = await counsellorOffer(pilot, world, offered.application);
    expect(offer.conditions).toEqual([]);
  });

  it('adds the deposit condition once HQ approves the intake’s deposit (CMS-FIN-01)', async () => {
    fees = await approvedDeposit(pilot, book, world);
    const offered = await offeredApplicant('deposit-on');
    applicant = offered.applicant;
    application = offered.application;
    const offer = await counsellorOffer(pilot, world, application);
    expect(offer.conditions).toEqual([
      expect.objectContaining({ code: 'deposit', status: 'pending', method: null }),
    ]);
    conditionId = offer.conditions[0]!.id;
    const accepted = await acceptOffer(
      pilot,
      applicant,
      application,
      offer.id,
      `t-${randomUUID()}`,
    );
    expect(accepted.status).toBe(200);
  });

  it('lets no counsellor decide the deposit', async () => {
    const offer = await counsellorOffer(pilot, world, application);
    const decided = await call(
      pilot,
      'POST',
      `/v1/tenants/${world.franchise}/applications/${application.id}/offers/${offer.id}/conditions/${conditionId}/decision`,
      await staffToken(pilot, world.counsellor),
      { body: { status: 'met', method: 'video_call', documentId: null } },
    );
    expect(decided.status).toBeGreaterThanOrEqual(400);
    expect(await depositCondition()).toEqual({ status: 'pending', method: null });
  });

  it('bills the applicant only by one deposit invoice of the HQ book', async () => {
    const otherPerson = await draftDepositInvoice(pilot, book, randomUUID(), conditionId, fees);
    expect(otherPerson).toMatchObject({
      status: 422,
      body: { code: 'finance.deposit_not_billable' },
    });

    const draft = await draftDepositInvoice(pilot, book, applicant.personId, conditionId, fees);
    expect(draft.status).toBe(201);
    const second = await draftDepositInvoice(pilot, book, applicant.personId, conditionId, fees);
    expect(second.status).toBe(409);

    const invoice = await issueDraft(pilot, book, draft.body.id);
    expect(invoice).toMatchObject({ status: 'issued', totalMinor: DEPOSIT_MINOR });
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(0);
    expect(await depositCondition()).toEqual({ status: 'pending', method: null });

    // Paid by hosted checkout; the provider replays its webhook.
    const session = await openCheckout(pilot, applicant, invoice, world.authorizationId);
    const payment = paymentEvent(session.sessionId, invoice.totalMinor);
    expect(await deliverWebhook(pilot, book, payment)).toBe(200);
    expect(await deliverWebhook(pilot, book, payment)).toBe(200);
  });

  it('meets the deposit once its payment is posted, however often it runs (CMS-FIN-02)', async () => {
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(1);
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(0);
    expect(await depositCondition()).toEqual({ status: 'met', method: 'payment' });
  });
});
