import { fakeStatementFile } from '../../modules/finance/index.js';
import type { PilotApp } from './pilot-app.js';
import { bookDate, type PilotBook, type PilotPaymentEvent } from './pilot-finance.js';
import { call, expectCall, staffToken, type PilotResponse } from './pilot-people.js';
import { sha256Hex, type PilotUpload } from './pilot-storage.js';

// The settlement half of the CMS pilot journey over the API (Milestone 1
// task 68; CMS-FIN-02, CMS-FIN-03, CMS-FIN-06): the provider's statement
// reconciled against the posted payment (HQ finance, two people), a refund
// requested by the franchise's officer and approved by a second person,
// and the pilot reports' totals.

const DAY_MS = 86_400_000;

/** A reconciliation run, as the run routes answer it. */
export interface PilotRun {
  readonly id: string;
  readonly status: string;
  readonly matchedCount: number;
  readonly openItemCount: number;
  readonly outOfBalance?: boolean;
}

/** HQ's officer sets the reconciliation cutoff and HQ's approver approves it (task 32). */
export async function approveCutoff(pilot: PilotApp, book: PilotBook): Promise<void> {
  const base = `/v1/tenants/${book.tenantId}`;
  const opening = await expectCall<{ id: string }>(
    201,
    pilot,
    'POST',
    `${base}/provider-accounts/${book.providerAccountId}/reconciliation-openings`,
    await staffToken(pilot, book.people.hqOfficer),
    { body: { cutoffDate: bookDate(pilot) } },
  );
  await expectCall(
    200,
    pilot,
    'POST',
    `${base}/reconciliation-openings/${opening.id}/decision`,
    await staffToken(pilot, book.people.hqApprover),
    { body: { action: 'approve' } },
  );
}

/** Uploads the provider's statement of the payment's day as HQ's officer; returns the file id. */
export async function uploadStatement(
  pilot: PilotApp,
  book: PilotBook,
  payment: PilotPaymentEvent,
): Promise<string> {
  const day = bookDate(pilot);
  const bytes = fakeStatementFile({
    statementRef: `stmt_${payment.eventId}`,
    accountRef: book.accountRef,
    currency: 'XTS',
    periodStart: day,
    periodEnd: day,
    lines: [
      {
        kind: 'charge',
        providerRef: payment.paymentRef,
        amountMinor: payment.amountMinor,
        bookedOn: day,
      },
    ],
  });
  const base = `/v1/tenants/${book.tenantId}/provider-statement-files`;
  const token = await staffToken(pilot, book.people.hqOfficer);
  const created = await expectCall<{ file: { id: string }; upload: PilotUpload }>(
    201,
    pilot,
    'POST',
    base,
    token,
    { body: { sizeBytes: bytes.length, sha256: sha256Hex(bytes) } },
  );
  pilot.storage.receiveUpload(created.upload, bytes);
  await expectCall(200, pilot, 'POST', `${base}/${created.file.id}/complete`, token);
  await pilot.verifyFile(book.tenantId, created.file.id);
  return created.file.id;
}

/** Imports the statement once its day has ended and proposes the run (HQ's officer). */
export async function proposeRun(
  pilot: PilotApp,
  book: PilotBook,
  fileId: string,
): Promise<PilotRun> {
  // A statement is imported only after its last day has ended (task 32).
  pilot.clock.now = new Date(pilot.clock.now.getTime() + 2 * DAY_MS);
  const base = `/v1/tenants/${book.tenantId}`;
  const token = await staffToken(pilot, book.people.hqOfficer);
  const statement = await expectCall<{ id: string }>(
    201,
    pilot,
    'POST',
    `${base}/provider-statements`,
    token,
    { body: { providerAccountId: book.providerAccountId, fileId } },
  );
  return expectCall<PilotRun>(
    201,
    pilot,
    'POST',
    `${base}/provider-statements/${statement.id}/reconciliation-runs`,
    token,
    { body: {} },
  );
}

/** A run step (`post` or `close`) as `by`; only HQ's approver role may take it (task 32). */
export async function stepRun(
  pilot: PilotApp,
  book: PilotBook,
  runId: string,
  step: 'post' | 'close',
  by: 'hqOfficer' | 'hqApprover',
): Promise<PilotResponse<PilotRun & { code?: string }>> {
  return call(
    pilot,
    'POST',
    `/v1/tenants/${book.tenantId}/reconciliation-runs/${runId}/${step}`,
    await staffToken(pilot, book.people[by]),
  );
}

/** A refund, as the refund routes answer it. */
export interface PilotRefund {
  readonly id: string;
  readonly status: string;
  readonly code?: string;
  readonly journalEntryId?: string | null;
}

/** The franchise's officer asks to refund the payment because the programme was cancelled. */
export async function requestRefund(
  pilot: PilotApp,
  book: PilotBook,
  paymentId: string,
  amountMinor: string,
): Promise<PilotRefund> {
  return expectCall<PilotRefund>(
    201,
    pilot,
    'POST',
    `/v1/tenants/${book.tenantId}/payments/${paymentId}/refunds`,
    await staffToken(pilot, book.people.officer),
    { body: { amountMinor, reasonCode: 'program_cancelled' } },
  );
}

/** A refund decision as `by` (fresh step-up); the requester may never approve their own. */
export async function decideRefund(
  pilot: PilotApp,
  book: PilotBook,
  refundId: string,
  by: 'officer' | 'approver',
): Promise<PilotResponse<PilotRefund>> {
  return call(
    pilot,
    'POST',
    `/v1/tenants/${book.tenantId}/refunds/${refundId}/decision`,
    await staffToken(pilot, book.people[by]),
    { body: { action: 'approve' } },
  );
}

/** One pilot report of the book for a calendar year, as named columns per row (task 66). */
export async function bookReport(
  pilot: PilotApp,
  book: PilotBook,
  reportCode: 'invoices_collected' | 'refunds',
  year: number,
): Promise<Record<string, string>[]> {
  const report = await expectCall<{ columns: string[]; rows: string[][] }>(
    200,
    pilot,
    'GET',
    `/v1/tenants/${book.tenantId}/finance-reports/${reportCode}` +
      `?periodFrom=${year}-01-01&periodTo=${year}-12-31`,
    await staffToken(pilot, book.people.officer),
  );
  return report.rows.map((row) =>
    Object.fromEntries(report.columns.map((column, index) => [column, row[index]!])),
  );
}
