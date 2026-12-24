import type { QuotaCounter } from '../model-calls/application/ports.js';
import type { ValkeyConnection } from './valkey-connection.js';

// The quota counters on Valkey, under the gateway's own key prefix.

/** The prefix of every quota key; the ACL allows only `ivu:aigw:*`. */
export const QUOTA_KEY_PREFIX = 'ivu:aigw:quota:';

/** Quota counters in Valkey. */
export class ValkeyQuotaCounter implements QuotaCounter {
  constructor(private readonly connection: ValkeyConnection) {}

  /** INCRBY and, only for a new key, PEXPIRE NX in one MULTI, so a window always ends. */
  async add(key: string, amount: number, ttlMs: number): Promise<number> {
    const client = await this.connection.ready();
    const fullKey = QUOTA_KEY_PREFIX + key;
    const replies = await client
      .multi()
      .incrby(fullKey, Math.trunc(amount))
      .pexpire(fullKey, Math.max(1, Math.trunc(ttlMs)), 'NX')
      .exec();
    const [error, total] = replies?.[0] ?? [new Error('no reply'), null];
    if (error !== null || typeof total !== 'number') {
      throw new Error('the quota counter did not answer');
    }
    return total;
  }

  async read(key: string): Promise<number> {
    const client = await this.connection.ready();
    const value = await client.get(QUOTA_KEY_PREFIX + key);
    if (value === null) return 0;
    // A value that is not a count fails closed (the quota refuses the call).
    if (!/^-?\d{1,15}$/.test(value)) throw new Error('the quota counter holds no count');
    return Number(value);
  }
}
