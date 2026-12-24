import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  webhookRateLimitKey,
  withTransactionContext,
  type CounterStore,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { PaymentError } from '../domain/payment-error.js';
import type { PaymentProvider, VerifiedWebhookEvent } from '../domain/payment-provider.js';
import { WebhookRefusedError } from '../domain/webhook-signature.js';
import { PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID } from './payment-access.js';
import { applyEvent } from './webhook-events.js';
import type { WebhookRefusalAudit } from './webhook-refusals.js';

export { civilDate, receiptNumber } from './webhook-events.js';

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
