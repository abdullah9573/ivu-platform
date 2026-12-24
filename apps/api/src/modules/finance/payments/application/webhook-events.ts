import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import {
  allocateDocumentNumber,
  openLedgerAccount,
  postJournalEntry,
} from '../../ledger/application/ledger-writes.js';
import { LedgerError } from '../../ledger/domain/ledger-error.js';
import { splitPayment, type PaymentSplit } from '../domain/allocation.js';
import type { VerifiedWebhookEvent } from '../domain/payment-provider.js';
import type { ProviderAccountMatch, WebhookResult } from './webhooks.js';

// Step 6 of the signed payment webhook (Milestone 1 task 31; CMS-FIN-02,
// FINF-04; database design D6): one verified event applied in one
// transaction in its account's tenant scope, as the payment-webhooks
// service. The transaction itself is opened by receiveWebhook (webhooks.ts).

const logger = new Logger('PaymentWebhooks');

interface AccountRow extends Record<string, unknown> {
  provider: string;
  currency: string;
  time_zone: string;
}

interface SessionRow extends Record<string, unknown> {
  id: string;
  status: string;
  invoice_id: string;
  payer_person_id: string;
}

/** The civil date of `at` in the book's zone (D7), `YYYY-MM-DD`. */
export function civilDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** A gap-free receipt number, `RCT-<year>-<6+ digits>` (D13). */
export function receiptNumber(year: number, value: bigint): string {
  return `RCT-${year}-${value.toString().padStart(6, '0')}`;
}

async function insertEvent(
  tx: ContextTransaction,
  account: ProviderAccountMatch,
  event: VerifiedWebhookEvent,
  sha256: Buffer,
  result: Exclude<WebhookResult, 'replayed'>,
): Promise<string | undefined> {
  const inserted = await tx.execute<{ id: string }>(
    sql`INSERT INTO finance.provider_events (tenant_id, provider_account_id, provider_event_id,
                                             event_type, payload_sha256, result)
        VALUES (${account.tenantId}::uuid, ${account.id}::uuid, ${event.providerEventId},
                ${event.eventType}, ${sha256}, ${result})
        ON CONFLICT ON CONSTRAINT provider_events_once DO NOTHING
        RETURNING id::text AS id`,
  );
  return inserted.rows[0]?.id;
}

async function findAccount(
  tx: ContextTransaction,
  tenantId: string,
  code: string,
  currency: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT a.id::text AS id FROM finance.ledger_accounts a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.code = ${code} AND a.currency = ${currency}`,
  );
  return result.rows[0]?.id;
}

/**
 * The account with `code`, opened on first use in this transaction. Two
 * first payments racing for one account: the loser's transaction fails and
 * the provider retries it, which then finds the account.
 */
async function ensureAccount(
  tx: ContextTransaction,
  tenantId: string,
  currency: string,
  spec: {
    readonly code: string;
    readonly name: string;
    readonly type: 'asset' | 'liability';
    readonly normalSide: 'debit' | 'credit';
    readonly holder?: { readonly type: 'student'; readonly id: string };
    readonly enforceBalance?: boolean;
  },
): Promise<string> {
  const existing = await findAccount(tx, tenantId, spec.code, currency);
  if (existing !== undefined) return existing;
  return openLedgerAccount(tx, { tenantId, currency, ...spec });
}

/** Our own checkout reference, only within the matched account. */
async function readSession(
  tx: ContextTransaction,
  account: ProviderAccountMatch,
  event: VerifiedWebhookEvent,
): Promise<SessionRow | undefined> {
  if (event.checkoutSessionId === null) return undefined;
  return (
    await tx.execute<SessionRow>(
      sql`SELECT s.id::text AS id, s.status, s.invoice_id::text AS invoice_id,
                       s.payer_person_id::text AS payer_person_id
                  FROM finance.checkout_sessions s
                 WHERE s.tenant_id = ${account.tenantId}::uuid
                   AND s.id = ${event.checkoutSessionId}::uuid
                   AND s.provider_account_id = ${account.id}::uuid
                 FOR UPDATE`,
    )
  ).rows[0];
}

/** Applies one verified event in the account's tenant scope. */
export async function applyEvent(
  tx: ContextTransaction,
  now: Date,
  account: ProviderAccountMatch,
  event: VerifiedWebhookEvent,
  sha256: Buffer,
): Promise<WebhookResult> {
  // A replay does nothing (FINF-04): checked first, and the unique key on
  // insert holds for two deliveries at once.
  const seen = await tx.execute<{ one: number }>(
    sql`SELECT 1 AS one FROM finance.provider_events e
         WHERE e.tenant_id = ${account.tenantId}::uuid
           AND e.provider_account_id = ${account.id}::uuid
           AND e.provider_event_id = ${event.providerEventId}`,
  );
  if (seen.rows.length > 0) return 'replayed';

  const accountRow = (
    await tx.execute<AccountRow>(
      sql`SELECT a.provider, a.currency, a.time_zone FROM finance.provider_accounts a
           WHERE a.tenant_id = ${account.tenantId}::uuid AND a.id = ${account.id}::uuid`,
    )
  ).rows[0];
  if (accountRow === undefined) throw new LedgerError('finance.account_not_found');

  const session = await readSession(tx, account, event);

  if (event.kind === 'other') {
    await insertEvent(tx, account, event, sha256, 'ignored');
    return 'ignored';
  }
  if (session === undefined) {
    // Money may have moved without a session we know: reconciliation finds
    // it (task 32); nothing is posted on an unmatched event.
    logger.warn({ eventType: event.eventType }, 'Payment webhook matched no checkout session');
    await insertEvent(tx, account, event, sha256, 'unmatched');
    return 'unmatched';
  }
  const live = session.status === 'creating' || session.status === 'open';
  if (event.kind === 'checkout_expired' || event.kind === 'checkout_failed') {
    if (!live) {
      await insertEvent(tx, account, event, sha256, 'ignored');
      return 'ignored';
    }
    await tx.execute(
      sql`UPDATE finance.checkout_sessions s
             SET status = ${event.kind === 'checkout_expired' ? 'expired' : 'failed'}
           WHERE s.tenant_id = ${account.tenantId}::uuid AND s.id = ${session.id}::uuid`,
    );
    await insertEvent(tx, account, event, sha256, 'session_closed');
    return 'session_closed';
  }
  return applyCompleted(tx, now, { account, accountRow, event, sha256, session, live });
}

/** A `checkout_completed` event matched to its account and session. */
interface CompletedEvent {
  readonly account: ProviderAccountMatch;
  readonly accountRow: AccountRow;
  readonly event: VerifiedWebhookEvent;
  readonly sha256: Buffer;
  readonly session: SessionRow;
  readonly live: boolean;
}

/** The payment being posted for a recorded `checkout_completed` event. */
interface Posting extends CompletedEvent {
  readonly eventRowId: string;
  readonly amountMinor: bigint;
  readonly capturedAt: Date;
  readonly paymentDate: string;
  readonly effectiveOn: string;
}

async function applyCompleted(
  tx: ContextTransaction,
  now: Date,
  completed: CompletedEvent,
): Promise<WebhookResult> {
  const { account, accountRow, event, sha256, session } = completed;
  // checkout_completed: the provider verified fields are present (adapter).
  const amountMinor = event.amountMinor!;
  if (event.currency !== accountRow.currency) {
    logger.warn(
      { eventType: event.eventType },
      'Payment webhook in another currency than its account',
    );
    await insertEvent(tx, account, event, sha256, 'currency_mismatch');
    return 'currency_mismatch';
  }
  const duplicate = await tx.execute<{ one: number }>(
    sql`SELECT 1 AS one FROM finance.payments p
         WHERE p.tenant_id = ${account.tenantId}::uuid
           AND p.provider_account_id = ${account.id}::uuid
           AND p.provider_payment_ref = ${event.paymentRef}`,
  );
  if (duplicate.rows.length > 0) {
    await insertEvent(tx, account, event, sha256, 'duplicate_payment');
    return 'duplicate_payment';
  }

  const eventRowId = await insertEvent(tx, account, event, sha256, 'posted');
  if (eventRowId === undefined) return 'replayed';
  // The payment's date is the provider's capture time in the book's zone,
  // not the processing time: a late delivery or retry keeps the date the
  // provider's statement shows (task 32; decision log 2026-12-22).
  const capturedAt = event.capturedAt ?? now;
  const paymentDate = civilDate(capturedAt, accountRow.time_zone);
  const effectiveOn = await ledgerDate(tx, now, account, accountRow, paymentDate);
  await postPayment(tx, {
    ...completed,
    eventRowId,
    amountMinor,
    capturedAt,
    paymentDate,
    effectiveOn,
  });
  if (completed.live) {
    await tx.execute(
      sql`UPDATE finance.checkout_sessions s SET status = 'completed'
           WHERE s.tenant_id = ${account.tenantId}::uuid AND s.id = ${session.id}::uuid`,
    );
  }
  return 'posted';
}

/**
 * The ledger date is the payment date while its period is open; a payment
 * captured in a period that has since closed posts on the processing day
 * instead (receipts after period close), never earlier, so a late
 * delivery or retry still posts once (FINF-04).
 */
async function ledgerDate(
  tx: ContextTransaction,
  now: Date,
  account: ProviderAccountMatch,
  accountRow: AccountRow,
  paymentDate: string,
): Promise<string> {
  const periodOpen = await tx.execute<{ one: number }>(
    sql`SELECT 1 AS one FROM finance.accounting_periods p
         WHERE p.tenant_id = ${account.tenantId}::uuid AND p.status = 'open'
           AND ${paymentDate}::date BETWEEN p.period_start AND p.period_end`,
  );
  return periodOpen.rows.length > 0 ? paymentDate : civilDate(now, accountRow.time_zone);
}

/** Posts the cash and its allocation, then records the payment and its receipt. */
async function postPayment(tx: ContextTransaction, posting: Posting): Promise<void> {
  const tenantId = posting.account.tenantId;
  const currency = posting.accountRow.currency;
  const payer = posting.session.payer_person_id;
  const { amountMinor, eventRowId, effectiveOn } = posting;
  const clearing = await ensureAccount(tx, tenantId, currency, {
    code: `provider_clearing.${posting.accountRow.provider}`,
    name: 'Payment provider clearing',
    type: 'asset',
    normalSide: 'debit',
  });
  // Unallocated cash belongs to the student until applied (03 §2.11).
  const credit = await ensureAccount(tx, tenantId, currency, {
    code: `credit.student:${payer}`,
    name: 'Student credit',
    type: 'liability',
    normalSide: 'credit',
    holder: { type: 'student', id: payer },
    enforceBalance: true,
  });

  // The cash: Dr provider clearing / Cr the student's credit account.
  const payment = await postJournalEntry(tx, {
    tenantId,
    idempotencyKey: `payment:${eventRowId}`,
    effectiveOn,
    kind: 'payment',
    description: 'Payment received through the payment provider',
    source: { module: 'finance', type: 'provider_event', id: eventRowId },
    lines: [
      { accountId: clearing, currency, amountMinor, memoCode: 'payment' },
      { accountId: credit, currency, amountMinor: -amountMinor, memoCode: 'payment' },
    ],
  });
  const allocation = await allocateToInvoice(tx, posting, credit);
  await recordPayment(tx, posting, payment.entryId, allocation);
}

/** The allocated share of a payment and its journal entry, if any. */
interface Allocation {
  readonly split: PaymentSplit;
  readonly entryId: string | undefined;
}

/**
 * The allocation: up to the invoice's open balance, now (a credit note or
 * another payment may have lowered it since the checkout opened).
 */
async function allocateToInvoice(
  tx: ContextTransaction,
  posting: Posting,
  credit: string,
): Promise<Allocation> {
  const tenantId = posting.account.tenantId;
  const currency = posting.accountRow.currency;
  const payer = posting.session.payer_person_id;
  const { eventRowId, effectiveOn, session } = posting;
  const open = BigInt(
    (
      await tx.execute<{ open: string }>(
        sql`SELECT finance.invoice_open_minor(${tenantId}::uuid, ${session.invoice_id}::uuid)::text AS open`,
      )
    ).rows[0]!.open,
  );
  const split = splitPayment(posting.amountMinor, open);
  if (split.allocatedMinor <= 0n) return { split, entryId: undefined };
  const receivable = await findAccount(tx, tenantId, `ar.student:${payer}`, currency);
  if (receivable === undefined) throw new LedgerError('finance.account_not_found');
  const entry = await postJournalEntry(tx, {
    tenantId,
    idempotencyKey: `allocation:${eventRowId}`,
    effectiveOn,
    kind: 'allocation',
    description: 'Payment allocated to an invoice',
    source: { module: 'finance', type: 'provider_event', id: eventRowId },
    lines: [
      { accountId: credit, currency, amountMinor: split.allocatedMinor, memoCode: 'allocation' },
      {
        accountId: receivable,
        currency,
        amountMinor: -split.allocatedMinor,
        memoCode: 'allocation',
      },
    ],
  });
  return { split, entryId: entry.entryId };
}

/** Records the payment with its receipt number and its allocation row. */
async function recordPayment(
  tx: ContextTransaction,
  posting: Posting,
  paymentEntryId: string,
  allocation: Allocation,
): Promise<void> {
  const tenantId = posting.account.tenantId;
  const currency = posting.accountRow.currency;
  const payer = posting.session.payer_person_id;
  const { account, event, session, eventRowId, amountMinor, capturedAt, paymentDate } = posting;
  // The gap-free receipt number after every posting (D13): only plain
  // inserts and the checkout's status follow, and a rollback gives it back.
  const year = Number(posting.effectiveOn.slice(0, 4));
  const receiptValue = await allocateDocumentNumber(tx, {
    tenantId,
    seriesCode: 'receipt',
    periodYear: year,
  });
  const paymentId = (
    await tx.execute<{ id: string }>(
      sql`INSERT INTO finance.payments (tenant_id, provider_account_id, provider_event_row_id,
                                        checkout_session_id, provider_payment_ref,
                                        payer_person_id, amount_minor, currency, status,
                                        receipt_number, journal_entry_id, captured_at,
                                        payment_date)
          VALUES (${tenantId}::uuid, ${account.id}::uuid, ${eventRowId}::uuid,
                  ${session.id}::uuid, ${event.paymentRef}, ${payer}::uuid,
                  ${amountMinor.toString()}::bigint, ${currency}, 'succeeded',
                  ${receiptNumber(year, receiptValue)}, ${paymentEntryId}::uuid,
                  ${capturedAt.toISOString()}::timestamptz, ${paymentDate}::date)
          RETURNING id::text AS id`,
    )
  ).rows[0]!.id;
  if (allocation.entryId !== undefined) {
    await tx.execute(
      sql`INSERT INTO finance.payment_allocations (tenant_id, payment_id, invoice_id, currency,
                                                   amount_minor, journal_entry_id)
          VALUES (${tenantId}::uuid, ${paymentId}::uuid, ${session.invoice_id}::uuid,
                  ${currency}, ${allocation.split.allocatedMinor.toString()}::bigint,
                  ${allocation.entryId}::uuid)`,
    );
  }
}
