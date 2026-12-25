import type { QuotaCounter } from '../application/ports.js';
import { ModelCallError } from './model-call-error.js';

// Per-tenant quotas (SRS §18 "cost quotas", TEN-08 noisy neighbours;
// Milestone 2 task 17): calls per minute and tokens per day, each counted
// per tenant in fixed windows. One tenant's use never spends another's: the
// tenant is the one the call acts for, already bound to the caller's scope.
//
// Tokens are reserved before the call (a high estimate of the prompt plus
// the most the answer may use) and settled to the real count after it, so
// parallel calls cannot overrun the day's limit (security review of task
// 17: check-then-charge would let every call in a burst pass). A call that
// never reached the provider gets its reservation back; a failed provider
// call keeps it (the provider may have billed the attempts).
//
// Fails closed: when the counter cannot answer, the call is refused with
// `quota_unavailable` (unlike the API's rate limit, which fails open), so
// an outage of Valkey can never become unbounded model spend.

/** The limits, the same for every tenant for now. */
export interface QuotaLimits {
  readonly callsPerMinute: number;
  readonly tokensPerDay: number;
}

/** Tokens held for one admitted call until it is settled. */
export interface TokenReservation {
  readonly tenantId: string;
  readonly key: string;
  readonly tokens: number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * A high token estimate of a prompt: one token per two characters (English
 * averages about four; other scripts use more tokens per character).
 */
export function estimatePromptTokens(characters: number): number {
  return Math.ceil(characters / 2);
}

/** The counter keys of a tenant's windows (the counter adds its own prefix). */
export function quotaKeys(tenantId: string, now: Date): { calls: string; tokens: string } {
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  const day = Math.floor(now.getTime() / DAY_MS);
  return { calls: `calls:${tenantId}:${minute}`, tokens: `tokens:${tenantId}:${day}` };
}

/** Admits, reserves and settles model calls against a tenant's quotas. */
export class TenantQuota {
  constructor(
    private readonly counter: QuotaCounter,
    private readonly limits: QuotaLimits,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Counts one call against the per-minute limit; the cheap first check,
   * before any redaction work. Throws `quota_exceeded` or `quota_unavailable`.
   */
  async admitCall(tenantId: string): Promise<void> {
    let calls: number;
    try {
      calls = await this.counter.add(quotaKeys(tenantId, this.now()).calls, 1, 2 * MINUTE_MS);
    } catch {
      throw new ModelCallError('quota_unavailable');
    }
    if (calls > this.limits.callsPerMinute) throw new ModelCallError('quota_exceeded');
  }

  /**
   * Reserves `tokens` of the day's budget, right before the provider call.
   * Throws `quota_exceeded` over the limit (the reservation is given back)
   * or `quota_unavailable` when the counter cannot answer.
   */
  async reserve(tenantId: string, tokens: number): Promise<TokenReservation> {
    const key = quotaKeys(tenantId, this.now()).tokens;
    const reserved = Math.max(0, Math.ceil(tokens));
    let total: number;
    try {
      total = await this.counter.add(key, reserved, 2 * DAY_MS);
    } catch {
      throw new ModelCallError('quota_unavailable');
    }
    if (total > this.limits.tokensPerDay) {
      await this.counter.add(key, -reserved, 2 * DAY_MS).catch(() => undefined);
      throw new ModelCallError('quota_exceeded');
    }
    return { tenantId, key, tokens: reserved };
  }

  /**
   * Replaces the reservation by the real count (0 gives it all back). Its
   * failure is reported to the caller, which logs it: the run row keeps the
   * exact tokens either way.
   */
  async settle(reservation: TokenReservation, actualTokens: number): Promise<void> {
    const delta = Math.max(0, Math.ceil(actualTokens)) - reservation.tokens;
    if (delta === 0) return;
    await this.counter.add(reservation.key, delta, 2 * DAY_MS);
  }
}
