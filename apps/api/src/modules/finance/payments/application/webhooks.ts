import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  webhookRateLimitKey,
  withTransactionContext,
  type ContextTransaction,
  type CounterStore,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  allocateDocumentNumber,
  openLedgerAccount,
  postJournalEntry,
} from '../../ledger/application/ledger-writes.js';
import { LedgerError } from '../../ledger/domain/ledger-error.js';
import { splitPayment } from '../domain/allocation.js';
import { PaymentError } from '../domain/payment-error.js';
import type { PaymentProvider, VerifiedWebhookEvent } from '../domain/payment-provider.js';
import { WebhookRefusedError } from '../domain/webhook-signature.js';
import { PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID } from './payment-access.js';
import type { WebhookRefusalAudit } from './webhook-refusals.js';

// The signed payment webhook (Milestone 1 task 31; CMS-FIN-02, FINF-04;
// database design D6 "Webhooks", "Retries"; architecture 01 §6.3 C; threat
// model INT-1, AUD-7). In this order, each step before the next:
//
// 1. the body size cap: Fastify refuses a larger body with 413 while it
//    reads it, before any of this runs (@BodyLimit on the route);
// 2. the provider code must be this environment's provider (404 otherwise);
// 3. the signature over the raw bytes, with the timestamp tolerance and a
//    constant-time compare, before anything is parsed or stored (400): it
//    costs no I/O;
// 4. the rate limit per provider and minute on verified requests only,
//    before any lookup (429), so forged requests never use up the budget of
//    the real ones (the edge limit per source, task 12, takes the floods);
// 5. the provider account, and so the tenant, from the verified account
//    reference only (finance.lookup_provider_account(); never the URL, a
//    header or any unsigned field);
// 6. one transaction in that tenant's scope, as the payment-webhooks
//    service: the event once per account (a replay does nothing), the
//    payment and its posting, the allocation to the invoice, the checkout's
//    new status.
//
// Every refusal is counted and audited aggregated on the HQ stream (AUD-7).

/** What the webhook path needs. */
export interface WebhookDeps {
  readonly db: Database;
  readonly provider: PaymentProvider;
  readonly counters: CounterStore;
  /** PAYMENT_WEBHOOK_RATE_LIMIT_PER_MINUTE. */
  readonly ratePerMinute: number;
  readonly refusals: WebhookRefusalAudit;
  readonly now: () => Date;
  /**
   * The account lookup; the database function by default. Replaced only in
   * unit tests, to prove a refused request never reaches it.
   */
  readonly lookupAccount?: (
    db: Database,
    provider: string,
    accountRef: string,
  ) => Promise<ProviderAccountMatch | undefined>;
}

/** The account a verified webhook names (finance.lookup_provider_account()). */
export interface ProviderAccountMatch {
  readonly id: string;
  readonly tenantId: string;
}

/** What one verified event did. */
export type WebhookResult =
  | 'posted'
  | 'session_closed'
  | 'ignored'
  | 'unmatched'
  | 'duplicate_payment'
  | 'currency_mismatch'
  | 'replayed';

const RATE_WINDOW_MS = 60_000;
const CAPTURE_SKEW_MS = 5 * 60_000;
const UNIQUE_VIOLATION = '23505';
const logger = new Logger('PaymentWebhooks');

function webhookContext(tenantIds: readonly string[]): TransactionContext {
  return {
    tenantIds,
    personId: null,
    servicePrincipalId: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID,
    scopeAll: false,
  };
}

/** The database lookup of a verified account reference (02 D6). */
export async function lookupProviderAccount(
  db: Database,
  provider: string,
  accountRef: string,
): Promise<ProviderAccountMatch | undefined> {
  return withTransactionContext(db, webhookContext([]), async (tx) => {
    const result = await tx.execute<{ id: string; tenant_id: string }>(
      sql`SELECT l.id::text AS id, l.tenant_id::text AS tenant_id
            FROM finance.lookup_provider_account(${provider}, ${accountRef}) l`,
    );
    const row = result.rows[0];
    return row === undefined ? undefined : { id: row.id, tenantId: row.tenant_id };
  });
}

async function withinRateLimit(deps: WebhookDeps): Promise<boolean> {
  const nowMs = deps.now().getTime();
  const windowStart = nowMs - (nowMs % RATE_WINDOW_MS);
  try {
    const { count } = await deps.counters.increment(
      webhookRateLimitKey(deps.provider.provider, windowStart),
      RATE_WINDOW_MS + 5_000,
    );
    return count <= deps.ratePerMinute;
  } catch {
    // Fail open like the API's other limits: the signature still guards
    // every write; the edge limit (Milestone 1 task 12) comes on top.
    return true;
  }
}

/**
 * Receives one webhook request. Throws PaymentError (404 unknown provider,
 * 400 refused, 429 over the limit); resolves when the event is recorded or
 * was already recorded (the provider then stops retrying).
 */
export async function receiveWebhook(
  deps: WebhookDeps,
  provider: string,
  rawBody: Buffer,
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Promise<WebhookResult> {
  if (deps.provider.provider === 'none' || provider !== deps.provider.provider) {
    throw new PaymentError('finance.webhook_provider_unknown');
  }
  let event: VerifiedWebhookEvent;
  try {
    if (!Buffer.isBuffer(rawBody)) throw new WebhookRefusedError('payload_invalid');
    event = deps.provider.verifyWebhook(rawBody, headers, deps.now());
  } catch (error) {
    if (!(error instanceof WebhookRefusedError)) throw error;
    await recordRefusal(deps, provider, error.reason);
    throw new PaymentError('finance.webhook_refused');
  }
  // A capture time in the future is not a fact yet: refused like a bad
  // payload (five minutes of clock skew allowed).
  if (
    event.capturedAt !== null &&
    event.capturedAt.getTime() > deps.now().getTime() + CAPTURE_SKEW_MS
  ) {
    await recordRefusal(deps, provider, 'payload_invalid');
    throw new PaymentError('finance.webhook_refused');
  }
  // Only verified requests count against the provider's budget, so a flood
  // of forged requests can never crowd out the real ones (task 31 security
  // review); the limit still comes before any database lookup.
  if (!(await withinRateLimit(deps))) {
    await recordRefusal(deps, provider, 'rate_limited');
    throw new PaymentError('finance.webhook_rate_limited');
  }
  const lookup = deps.lookupAccount ?? lookupProviderAccount;
  const account = await lookup(deps.db, provider, event.accountRef);
  if (account === undefined) {
    await recordRefusal(deps, provider, 'account_unknown');
    throw new PaymentError('finance.webhook_refused');
  }
  const sha256 = createHash('sha256').update(rawBody).digest();
  try {
    return await withTransactionContext(deps.db, webhookContext([account.tenantId]), (tx) =>
      applyEvent(tx, deps.now(), account, event, sha256),
    );
  } catch (error) {
    // Two deliveries of one event at once: the other one recorded it.
    if (isEventReplay(error)) return 'replayed';
    throw error;
  }
}

/**
 * Counts a refusal for the aggregated audit; a failing audit write is logged
 * and never turns the fixed refusal into a 500.
 */
async function recordRefusal(
  deps: WebhookDeps,
  provider: string,
  reason: WebhookRefusedError['reason'],
): Promise<void> {
  try {
    await deps.refusals.record(provider, reason);
  } catch {
    logger.error({ reason }, 'Refused payment webhook could not be audited');
  }
}

function isEventReplay(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (code === UNIQUE_VIOLATION && constraint === 'provider_events_once') return true;
    current = current.cause;
  }
  return false;
}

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

/** Applies one verified event in the account's tenant scope. */
async function applyEvent(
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

  // Our own checkout reference, only within the matched account.
  const session =
    event.checkoutSessionId === null
      ? undefined
      : (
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
  const tenantId = account.tenantId;
  const currency = accountRow.currency;
  const payer = session.payer_person_id;
  // The payment's date is the provider's capture time in the book's zone,
  // not the processing time: a late delivery or retry keeps the date the
  // provider's statement shows (task 32; decision log 2026-12-22).
  const capturedAt = event.capturedAt ?? now;
  const paymentDate = civilDate(capturedAt, accountRow.time_zone);
  // The ledger date is the payment date while its period is open; a payment
  // captured in a period that has since closed posts on the processing day
  // instead (receipts after period close), never earlier, so a late
  // delivery or retry still posts once (FINF-04).
  const periodOpen = await tx.execute<{ one: number }>(
    sql`SELECT 1 AS one FROM finance.accounting_periods p
         WHERE p.tenant_id = ${account.tenantId}::uuid AND p.status = 'open'
           AND ${paymentDate}::date BETWEEN p.period_start AND p.period_end`,
  );
  const effectiveOn =
    periodOpen.rows.length > 0 ? paymentDate : civilDate(now, accountRow.time_zone);

  const clearing = await ensureAccount(tx, tenantId, currency, {
    code: `provider_clearing.${accountRow.provider}`,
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

  // The allocation: up to the invoice's open balance, now (a credit note or
  // another payment may have lowered it since the checkout opened).
  const open = BigInt(
    (
      await tx.execute<{ open: string }>(
        sql`SELECT finance.invoice_open_minor(${tenantId}::uuid, ${session.invoice_id}::uuid)::text AS open`,
      )
    ).rows[0]!.open,
  );
  const split = splitPayment(amountMinor, open);
  let allocationEntryId: string | undefined;
  if (split.allocatedMinor > 0n) {
    const receivable = await findAccount(tx, tenantId, `ar.student:${payer}`, currency);
    if (receivable === undefined) throw new LedgerError('finance.account_not_found');
    allocationEntryId = (
      await postJournalEntry(tx, {
        tenantId,
        idempotencyKey: `allocation:${eventRowId}`,
        effectiveOn,
        kind: 'allocation',
        description: 'Payment allocated to an invoice',
        source: { module: 'finance', type: 'provider_event', id: eventRowId },
        lines: [
          {
            accountId: credit,
            currency,
            amountMinor: split.allocatedMinor,
            memoCode: 'allocation',
          },
          {
            accountId: receivable,
            currency,
            amountMinor: -split.allocatedMinor,
            memoCode: 'allocation',
          },
        ],
      })
    ).entryId;
  }

  // The gap-free receipt number after every posting (D13): only plain
  // inserts and the checkout's status follow, and a rollback gives it back.
  const year = Number(effectiveOn.slice(0, 4));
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
                  ${receiptNumber(year, receiptValue)}, ${payment.entryId}::uuid,
                  ${capturedAt.toISOString()}::timestamptz, ${paymentDate}::date)
          RETURNING id::text AS id`,
    )
  ).rows[0]!.id;
  if (allocationEntryId !== undefined) {
    await tx.execute(
      sql`INSERT INTO finance.payment_allocations (tenant_id, payment_id, invoice_id, currency,
                                                   amount_minor, journal_entry_id)
          VALUES (${tenantId}::uuid, ${paymentId}::uuid, ${session.invoice_id}::uuid,
                  ${currency}, ${split.allocatedMinor.toString()}::bigint,
                  ${allocationEntryId}::uuid)`,
    );
  }
  if (live) {
    await tx.execute(
      sql`UPDATE finance.checkout_sessions s SET status = 'completed'
           WHERE s.tenant_id = ${tenantId}::uuid AND s.id = ${session.id}::uuid`,
    );
  }
  return 'posted';
}
