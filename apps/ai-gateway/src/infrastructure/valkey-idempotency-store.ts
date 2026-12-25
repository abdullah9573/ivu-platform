import type { IdempotencyClaim, IdempotencyStore } from '../model-calls/application/ports.js';
import type { ValkeyConnection } from './valkey-connection.js';

// Idempotency keys of model calls on Valkey (AGENTS.md section 4 "retries
// are safe"; Milestone 2 task 17 domain review). One key per (tenant,
// calling service, Idempotency-Key), under the gateway's own prefix:
//   pending:<request hash>           while the call runs (10 minutes at most)
//   done:<request hash>:<run id>     after a success (24 hours)
// A refused or failed call deletes its key, so the caller may retry. The
// answer itself is never stored here: it may hold a student's words.

/** The prefix of idempotency keys; the ACL allows only `ivu:aigw:*`. */
export const IDEMPOTENCY_KEY_PREFIX = 'ivu:aigw:idem:';

const PENDING_TTL_MS = 10 * 60_000;
const DONE_TTL_MS = 24 * 60 * 60_000;
const VALUE = /^(pending|done):([0-9a-f]{64})(?::([0-9a-f-]{36}))?$/;

/** Reads a stored value; anything else is treated as a key in use. */
function parse(value: string | null, requestHash: string): IdempotencyClaim {
  const match = value === null ? null : VALUE.exec(value);
  if (match === null) return { status: 'in_progress' };
  if (match[2] !== requestHash) return { status: 'mismatch' };
  return match[1] === 'done' && match[3] !== undefined
    ? { status: 'replayed', runId: match[3] }
    : { status: 'in_progress' };
}

/** Idempotency keys in Valkey, on the gateway's one connection. */
export class ValkeyIdempotencyStore implements IdempotencyStore {
  constructor(private readonly connection: ValkeyConnection) {}

  async claim(scope: string, requestHash: string): Promise<IdempotencyClaim> {
    const redis = await this.connection.ready();
    const key = IDEMPOTENCY_KEY_PREFIX + scope;
    const set = await redis.set(key, `pending:${requestHash}`, 'PX', PENDING_TTL_MS, 'NX');
    if (set === 'OK') return { status: 'claimed' };
    return parse(await redis.get(key), requestHash);
  }

  async complete(scope: string, requestHash: string, runId: string): Promise<void> {
    const redis = await this.connection.ready();
    await redis.set(
      IDEMPOTENCY_KEY_PREFIX + scope,
      `done:${requestHash}:${runId}`,
      'PX',
      DONE_TTL_MS,
    );
  }

  async release(scope: string): Promise<void> {
    const redis = await this.connection.ready();
    await redis.del(IDEMPOTENCY_KEY_PREFIX + scope);
  }
}
