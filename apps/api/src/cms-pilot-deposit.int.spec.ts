import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  alertPaidEndedDeposits,
  failOverdueDeposits,
  meetPaidDeposits,
} from './modules/admissions/index.js';
import { HQ_TENANT_ID, type OperationalAlert } from './platform/index.js';
import { staffContext } from './platform/db/testing/identity-fixtures.js';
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
  backdateAcceptance,
  backdateInvoiceDue,
  counsellorOffer,
  draftDepositInvoice,
  issueDraft,
  openHqBook,
  refusalOf,
} from './testing/cms-pilot/pilot-deposit.js';
import {
  bookDate,
  deliverWebhook,
  openCheckout,
  paymentEvent,
  type PilotBook,
} from './testing/cms-pilot/pilot-finance.js';
import { call, expectCall, staffToken } from './testing/cms-pilot/pilot-people.js';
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

  it('refuses a deposit invoice outside the rules, and any other writer of the method', async () => {
    const offered = await offeredApplicant('deposit-rules');
    const offer = await counsellorOffer(pilot, world, offered.application);
    await acceptOffer(pilot, offered.applicant, offered.application, offer.id, `t-${randomUUID()}`);
    const pending = offer.conditions[0]!.id;
    // Another fee item than the intake's deposit in force on the offer's day.
    const wrongItem = await draftDepositInvoice(pilot, book, offered.applicant.personId, pending, {
      versionId: fees.versionId,
      depositItemId: randomUUID(),
    });
    expect(wrongItem).toMatchObject({
      status: 422,
      body: { code: 'finance.deposit_not_billable' },
    });

    // The database's own rules, below the API: no applicant invoice outside
    // HQ's book, no deposit line on a student invoice.
    const officer = staffContext(book.people.hqOfficer.personId, [HQ_TENANT_ID]);
    const franchiseInvoice = await refusalOf(
      pilot,
      'api',
      staffContext(world.franchiseAdmin.personId, [world.franchise]),
      sql`INSERT INTO finance.invoices (tenant_id, bill_to_person_id, fee_tenant_id,
            fee_schedule_version_id, currency, due_on, bill_to_kind, deposit_condition_id)
          VALUES (${world.franchise}::uuid, ${offered.applicant.personId}::uuid,
                  ${HQ_TENANT_ID}::uuid, ${fees.versionId}::uuid, 'XTS', current_date,
                  'applicant', ${pending}::uuid)`,
    );
    expect(franchiseInvoice).toContain('finance.deposit_invoice_invalid');
    const studentLine = await refusalOf(
      pilot,
      'api',
      officer,
      sql`WITH draft AS (
            INSERT INTO finance.invoices (tenant_id, bill_to_person_id, fee_tenant_id,
              fee_schedule_version_id, currency, due_on)
            VALUES (${HQ_TENANT_ID}::uuid, ${offered.applicant.personId}::uuid,
                    ${HQ_TENANT_ID}::uuid, ${fees.versionId}::uuid, 'XTS', current_date)
            RETURNING id)
          INSERT INTO finance.invoice_lines (tenant_id, invoice_id, line_no, fee_tenant_id,
            fee_schedule_version_id, fee_item_id, fee_kind, description, quantity,
            unit_amount_minor, amount_minor)
          SELECT ${HQ_TENANT_ID}::uuid, d.id, 1, ${HQ_TENANT_ID}::uuid, ${fees.versionId}::uuid,
                 ${fees.depositItemId}::uuid, 'deposit', 'Example enrolment deposit', 1,
                 ${DEPOSIT_MINOR}::bigint, ${DEPOSIT_MINOR}::bigint
            FROM draft d`,
    );
    expect(studentLine).toContain('finance.deposit_invoice_invalid');
    // The worker's role has no grant to write a condition at all: only its
    // definer meets one (the guard below it is covered by the definers).
    const direct = await refusalOf(
      pilot,
      'worker',
      { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
      sql`UPDATE admissions.offer_conditions SET status = 'met', method = 'payment',
                 decided_at = now() WHERE id = ${pending}::uuid`,
    );
    expect(direct).toContain('permission denied');
  });

  it('fails a billed deposit still unpaid 30 days after acceptance, so the offer can end', async () => {
    const unbilled = await offeredApplicant('deposit-unbilled');
    const unbilledOffer = await counsellorOffer(pilot, world, unbilled.application);
    await acceptOffer(
      pilot,
      unbilled.applicant,
      unbilled.application,
      unbilledOffer.id,
      `t-${randomUUID()}`,
    );
    await backdateAcceptance(pilot, unbilledOffer.id, 31);

    const offered = await offeredApplicant('deposit-late');
    const offer = await counsellorOffer(pilot, world, offered.application);
    await acceptOffer(pilot, offered.applicant, offered.application, offer.id, `t-${randomUUID()}`);
    const draft = await draftDepositInvoice(
      pilot,
      book,
      offered.applicant.personId,
      offer.conditions[0]!.id,
      fees,
    );
    const invoice = await issueDraft(pilot, book, draft.body.id);
    // A checkout opened before the offer ends; its payment lands after.
    const session = await openCheckout(pilot, offered.applicant, invoice, world.authorizationId);
    expect(await failOverdueDeposits(pilot.worker.writer)).toBe(0);
    await backdateAcceptance(pilot, offer.id, 31);
    // Due today: still the applicant's day, nothing fails.
    expect(await failOverdueDeposits(pilot.worker.writer)).toBe(0);
    await backdateInvoiceDue(pilot, invoice.id, 1);

    const alerts: OperationalAlert[] = [];
    expect(await failOverdueDeposits(pilot.worker.writer, (a) => alerts.push(a))).toBe(1);
    expect(await failOverdueDeposits(pilot.worker.writer)).toBe(0);
    // Never billed: it stays pending and HQ finance is told (a count only).
    const waiting = await counsellorOffer(pilot, world, unbilled.application);
    expect(waiting.conditions[0]).toMatchObject({ status: 'pending' });
    expect(alerts).toEqual([expect.objectContaining({ code: 'deposit-not-billed', subject: '1' })]);
    const late = await counsellorOffer(pilot, world, offered.application);
    expect(late.conditions[0]).toMatchObject({ status: 'failed', method: 'unpaid' });
    const withdrawn = await call(
      pilot,
      'POST',
      `/v1/tenants/${world.franchise}/applications/${offered.application.id}/offers/${offer.id}/withdrawal`,
      await staffToken(pilot, world.counsellor),
      { body: { reasonCode: 'conditions_cannot_be_met' } },
    );
    expect(withdrawn.status).toBe(200);

    // The payment lands for the lost offer: one refund alert, raised once.
    expect(
      await deliverWebhook(pilot, book, paymentEvent(session.sessionId, invoice.totalMinor)),
    ).toBe(200);
    const refunds: OperationalAlert[] = [];
    const alerted = new Set<string>();
    expect(await alertPaidEndedDeposits(pilot.worker.writer, (a) => refunds.push(a), alerted)).toBe(
      1,
    );
    expect(await alertPaidEndedDeposits(pilot.worker.writer, (a) => refunds.push(a), alerted)).toBe(
      0,
    );
    expect(refunds).toEqual([
      expect.objectContaining({ code: 'deposit-paid-for-ended-offer', subject: '1' }),
    ]);
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(0);
  });

  it('meets a deposit paid in full after a partial credit note (CMS-FIN-03)', async () => {
    const offered = await offeredApplicant('deposit-credit');
    const offer = await counsellorOffer(pilot, world, offered.application);
    await acceptOffer(pilot, offered.applicant, offered.application, offer.id, `t-${randomUUID()}`);
    const draft = await draftDepositInvoice(
      pilot,
      book,
      offered.applicant.personId,
      offer.conditions[0]!.id,
      fees,
    );
    const invoice = await issueDraft(pilot, book, draft.body.id);
    const credit = await expectCall<{ id: string }>(
      201,
      pilot,
      'POST',
      `/v1/tenants/${HQ_TENANT_ID}/invoices/${invoice.id}/credit-notes`,
      await staffToken(pilot, book.people.hqOfficer),
      { body: { reasonCode: 'billing_error', lines: [{ invoiceLineNo: 1, amountMinor: '5000' }] } },
    );
    await expectCall(
      200,
      pilot,
      'POST',
      `/v1/tenants/${HQ_TENANT_ID}/credit-notes/${credit.id}/approve`,
      await staffToken(pilot, book.people.hqApprover),
      { body: { issuedOn: bookDate(pilot) } },
    );
    const open = { ...invoice, totalMinor: '10000' };
    const session = await openCheckout(pilot, offered.applicant, open, world.authorizationId);
    expect(await deliverWebhook(pilot, book, paymentEvent(session.sessionId, '10000'))).toBe(200);
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(1);
  });

  it('honours a deposit paid after its deadline while the offer stands', async () => {
    const offered = await offeredApplicant('deposit-late-paid');
    const offer = await counsellorOffer(pilot, world, offered.application);
    await acceptOffer(pilot, offered.applicant, offered.application, offer.id, `t-${randomUUID()}`);
    const pending = offer.conditions[0]!.id;
    const draft = await draftDepositInvoice(pilot, book, offered.applicant.personId, pending, fees);
    const invoice = await issueDraft(pilot, book, draft.body.id);
    await backdateAcceptance(pilot, offer.id, 31);
    await backdateInvoiceDue(pilot, invoice.id, 1);
    expect(await failOverdueDeposits(pilot.worker.writer)).toBe(1);

    const session = await openCheckout(pilot, offered.applicant, invoice, world.authorizationId);
    expect(
      await deliverWebhook(pilot, book, paymentEvent(session.sessionId, invoice.totalMinor)),
    ).toBe(200);
    expect(await meetPaidDeposits(pilot.worker.writer)).toBe(1);
    const paid = await counsellorOffer(pilot, world, offered.application);
    expect(paid.conditions[0]).toMatchObject({ status: 'met', method: 'payment' });
    // Nothing is failed any more: the offer cannot be withdrawn for it.
    const withdrawn = await call(
      pilot,
      'POST',
      `/v1/tenants/${world.franchise}/applications/${offered.application.id}/offers/${offer.id}/withdrawal`,
      await staffToken(pilot, world.counsellor),
      { body: { reasonCode: 'conditions_cannot_be_met' } },
    );
    expect(withdrawn.status).toBeGreaterThanOrEqual(400);
  });

  it('pauses the deadline while an HQ waiver of the deposit is open', async () => {
    const offered = await offeredApplicant('deposit-waiver');
    const offer = await counsellorOffer(pilot, world, offered.application);
    await acceptOffer(pilot, offered.applicant, offered.application, offer.id, `t-${randomUUID()}`);
    const requested = await call(
      pilot,
      'POST',
      `/v1/tenants/${world.franchise}/applications/${offered.application.id}/offers/${offer.id}/conditions/${offer.conditions[0]!.id}/waiver-requests`,
      await staffToken(pilot, world.counsellor),
      { body: { reasonCode: 'exceptional_circumstances' } },
    );
    expect(requested.status).toBeLessThan(300);
    await backdateAcceptance(pilot, offer.id, 31);
    await failOverdueDeposits(pilot.worker.writer);
    const paused = await counsellorOffer(pilot, world, offered.application);
    expect(paused.conditions[0]).toMatchObject({ status: 'pending' });
  });
});
