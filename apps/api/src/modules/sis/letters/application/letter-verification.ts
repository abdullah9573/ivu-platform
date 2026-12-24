import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import type { LetterVerification } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  letterVerificationRateKey,
  withTransactionContext,
  type CounterStore,
  type Database,
} from '../../../../platform/index.js';
import { letterReferenceHash } from '../domain/letter-reference.js';

// The public check of an enrolment letter (Milestone 1 task 58; CMS-SIS-06,
// CMS-AWARD-03 "public credential verification with minimal disclosure and
// rate limits ... valid, revoked and unknown"). Anyone holding a letter
// sends its reference; the answer is valid, revoked or unknown and nothing
// else: no name, number, program or date, so the route discloses nothing
// a holder of the letter does not already have. Only the SHA-256 of the
// normalized reference reaches the database (sis.verify_enrolment_letter()).
//
// Floods are refused (429 `rate_limited`): the route has no caller, so one
// counter per minute for the route in the shared counter store, and a
// per-process window and in-flight cap that hold even when the store is
// down (fail closed for this route: a check can wait, an answer must not be
// guessed at). The per-client limit is the edge's.
// TODO(M1-12): the edge (WAF) rate limit per client on
// `POST /v1/enrolment-letter-verifications` before staging.

/** Checks per minute for the whole route, across the API's processes. */
export const LETTER_VERIFICATIONS_PER_MINUTE = 600;
/** Checks per minute in one process when the shared counter is unavailable. */
export const LETTER_VERIFICATIONS_PER_PROCESS_MINUTE = 120;
/** Checks one process runs at the same time. */
export const LETTER_VERIFICATIONS_IN_FLIGHT = 8;

const WINDOW_MS = 60_000;

/** A 429 with the fixed code of the API's rate limits. */
class RateLimitedException extends HttpException {
  constructor() {
    super({ code: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** The limits of the public check, one per process. */
export class LetterVerificationLimiter {
  private inFlight = 0;
  private windowStart = 0;
  private localCount = 0;

  constructor(
    private readonly options: {
      readonly counters?: CounterStore;
      readonly perMinute?: number;
      readonly perProcessMinute?: number;
      readonly maxInFlight?: number;
      readonly now?: () => Date;
    } = {},
  ) {}

  /** Runs `work` if the limits allow it, else refuses. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.inFlight >= (this.options.maxInFlight ?? LETTER_VERIFICATIONS_IN_FLIGHT)) {
      throw new ServiceUnavailableException({ code: 'sis.letter_verification_busy' });
    }
    this.inFlight += 1;
    try {
      await this.count();
      return await work();
    } finally {
      this.inFlight -= 1;
    }
  }

  private async count(): Promise<void> {
    const nowMs = (this.options.now ?? (() => new Date()))().getTime();
    const windowStart = nowMs - (nowMs % WINDOW_MS);
    if (windowStart !== this.windowStart) {
      this.windowStart = windowStart;
      this.localCount = 0;
    }
    this.localCount += 1;
    const counters = this.options.counters;
    if (counters !== undefined) {
      try {
        const { count } = await counters.increment(
          letterVerificationRateKey(windowStart),
          WINDOW_MS + 5_000,
        );
        if (count > (this.options.perMinute ?? LETTER_VERIFICATIONS_PER_MINUTE)) {
          throw new RateLimitedException();
        }
        return;
      } catch (error) {
        if (error instanceof RateLimitedException) throw error;
        // The shared counter is down: the per-process window decides.
      }
    }
    if (
      this.localCount > (this.options.perProcessMinute ?? LETTER_VERIFICATIONS_PER_PROCESS_MINUTE)
    ) {
      throw new RateLimitedException();
    }
  }
}

/** valid, revoked or unknown for a reference; a malformed one is unknown. */
export async function verifyLetter(
  db: Database,
  limiter: LetterVerificationLimiter,
  reference: string,
): Promise<LetterVerification> {
  return limiter.run(async () => {
    const hash = letterReferenceHash(reference);
    if (hash === undefined) return { status: 'unknown' };
    const result = await withTransactionContext(
      db,
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) =>
        tx.execute<{ status: LetterVerification['status'] }>(
          sql`SELECT sis.verify_enrolment_letter(${hash}::bytea) AS status`,
        ),
    );
    return { status: result.rows[0]?.status ?? 'unknown' };
  });
}
