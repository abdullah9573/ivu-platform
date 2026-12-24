import { admittedStudent, type PilotApplicant } from './testing/cms-pilot/pilot-admissions.js';
import { startPilotApp, type PilotApp } from './testing/cms-pilot/pilot-app.js';
import {
  TUITION_MINOR,
  approvedFees,
  deliverWebhook,
  issuedInvoice,
  debitTotal,
  entryAmounts,
  journalEntries,
  openBook,
  openCheckout,
  ownCheckout,
  paymentEvent,
  paymentIdOf,
  type PilotBook,
  type PilotInvoice,
  type PilotPaymentEvent,
} from './testing/cms-pilot/pilot-finance.js';
import {
  approveCutoff,
  bookReport,
  decideRefund,
  proposeRun,
  requestRefund,
  stepRun,
  uploadStatement,
} from './testing/cms-pilot/pilot-settlement.js';
import { pilotWorld, type PilotWorld } from './testing/cms-pilot/pilot-world.js';

// The CMS pilot journey, phase 3: the student's money over the API
// (Milestone 1 task 68; SRS §20 CMS pilot path; CMS-FIN-01..03, CMS-FIN-06).
// A student admitted through the API is billed from the franchise's
// approved fee schedule, pays by hosted checkout through the fake provider
// (a replayed webhook posts one ledger entry), HQ reconciles the provider's
// statement, the franchise refunds the payment with a second person's
// approval, and the pilot reports total it all exactly. The tests run in
// order and share the journey; money is in exact minor units (strings).

const DB = 'scratch_cms_pilot_finance';

let pilot: PilotApp;
let world: PilotWorld;
let student: PilotApplicant;
let book: PilotBook;
let invoice: PilotInvoice;
let payment: PilotPaymentEvent;
let billingYear: number;

/** The step: bills the student from the fee schedule HQ approved (CMS-FIN-01) */
async function billsFromApprovedFees(): Promise<void> {
  const fees = await approvedFees(pilot, book);
  expect(fees.status).toBe('approved');
  billingYear = pilot.clock.now.getUTCFullYear();
  invoice = await issuedInvoice(pilot, book, student.personId, fees);
  expect(invoice).toMatchObject({ status: 'issued', totalMinor: TUITION_MINOR });
}

/** The step: takes the payment by hosted checkout; a replayed webhook posts one ledger entry (CMS-FIN-02) */
async function takesPaymentOnce(): Promise<void> {
  const session = await openCheckout(pilot, student, invoice, world.authorizationId);
  expect(session.checkoutUrl).toBe(`/app/fees/return?session=${session.sessionId}`);
  payment = paymentEvent(session.sessionId, invoice.totalMinor);
  expect(await deliverWebhook(pilot, book, payment)).toBe(200);
  expect(await deliverWebhook(pilot, book, payment)).toBe(200);

  const entries = await journalEntries(pilot, book);
  expect(entries.filter((entry) => entry.kind === 'payment')).toHaveLength(1);
  const own = await ownCheckout(pilot, student, session.sessionId);
  expect(own).toMatchObject({ status: 'posted', balanceMinor: '0' });
  expect(own.receiptNumber).toMatch(/^RCT-\d{4}-\d{6,}$/);
}

/** The step: reconciles the provider statement with the payment, by two people (CMS-FIN-02) */
async function reconcilesStatement(): Promise<void> {
  await approveCutoff(pilot, book);
  const fileId = await uploadStatement(pilot, book, payment);
  const run = await proposeRun(pilot, book, fileId);
  expect(run).toMatchObject({ status: 'proposed', matchedCount: 1, openItemCount: 0 });
  // HQ's officer imported the statement and holds no approval role: posting
  // needs HQ's approver (the same-person rule is covered by task 32's suite).
  const own = await stepRun(pilot, book, run.id, 'post', 'hqOfficer');
  expect(own).toMatchObject({ status: 403, body: { code: 'forbidden' } });
  const posted = await stepRun(pilot, book, run.id, 'post', 'hqApprover');
  expect(posted.status).toBe(200);
  expect(posted.body).toMatchObject({ status: 'posted', outOfBalance: false });
}

/** The step: refunds the payment only with a second person’s approval (CMS-FIN-03) */
async function refundsWithSecondPerson(): Promise<void> {
  const paymentId = await paymentIdOf(pilot, payment.paymentRef);
  const refund = await requestRefund(pilot, book, paymentId, invoice.totalMinor);
  expect(refund.status).toBe('requested');
  const own = await decideRefund(pilot, book, refund.id, 'officer');
  // The requester holds no approval role, so a second person approves (D16;
  // the same-person rule itself is covered by task 54's suite).
  expect(own).toMatchObject({ status: 403, body: { code: 'forbidden' } });
  const approved = await decideRefund(pilot, book, refund.id, 'approver');
  expect(approved.status).toBe(200);
  expect(approved.body.status).toBe('succeeded');
  const refunds = (await journalEntries(pilot, book)).filter((entry) => entry.kind === 'refund');
  expect(refunds.map((entry) => entry.id)).toEqual([approved.body.journalEntryId]);
  // Balanced posting: the refund entry's lines sum to zero, for the whole amount.
  const amounts = await entryAmounts(pilot, book, refunds[0]!.id);
  expect(amounts.reduce((sum, amount) => sum + amount, 0n)).toBe(0n);
  expect(debitTotal(amounts)).toBe(invoice.totalMinor);
}

/** The step: totals the invoices, collections and refunds exactly in the pilot reports (CMS-FIN-06) */
async function totalsReports(): Promise<void> {
  // The SRS check compares the report totals with the ledger: the money the
  // payment and the refund entries moved, read from the ledger route.
  const entries = await journalEntries(pilot, book);
  const moved = async (kind: string) =>
    debitTotal(await entryAmounts(pilot, book, entries.find((entry) => entry.kind === kind)!.id));
  const collected = await bookReport(pilot, book, 'invoices_collected', billingYear);
  expect(collected).toEqual([
    expect.objectContaining({
      currency: 'XTS',
      invoice_count: '1',
      issued_minor: invoice.totalMinor,
      collected_minor: await moved('payment'),
    }),
  ]);
  // The refund is dated by the finance clock, which reconciliation moved on.
  const refunds = await bookReport(pilot, book, 'refunds', pilot.clock.now.getUTCFullYear());
  expect(refunds).toEqual([
    expect.objectContaining({
      reason_code: 'program_cancelled',
      refund_count: '1',
      refunded_minor: await moved('refund'),
    }),
  ]);
  expect(await moved('payment')).toBe(TUITION_MINOR);
}

describe('CMS pilot journey: fees, payment and refund (M1-68)', () => {
  beforeAll(async () => {
    pilot = await startPilotApp(DB);
    world = await pilotWorld(pilot);
    student = (await admittedStudent(pilot, world, 'finance-a')).applicant;
    book = await openBook(pilot, world.franchise);
  }, 300_000);

  afterAll(async () => {
    await pilot?.close();
  });

  it('bills the student from the fee schedule HQ approved (CMS-FIN-01)', billsFromApprovedFees);

  it(
    'takes the payment by hosted checkout; a replayed webhook posts one ledger entry (CMS-FIN-02)',
    takesPaymentOnce,
  );

  it(
    'reconciles the provider statement with the payment, by two people (CMS-FIN-02)',
    reconcilesStatement,
  );

  it(
    'refunds the payment only with a second person’s approval (CMS-FIN-03)',
    refundsWithSecondPerson,
  );

  it(
    'totals the invoices, collections and refunds exactly in the pilot reports (CMS-FIN-06)',
    totalsReports,
  );
});
