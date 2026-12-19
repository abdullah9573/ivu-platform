import { Redis } from 'ioredis';
import type { CacheKey } from './cache-keys.js';
import type { CacheStore, CounterHit, CounterStore } from './cache-store.js';

// The API's cache on Valkey (ElastiCache for Valkey in AWS; architecture
// section 12), as the `api` ACL user that may touch only `ivu:api:*` keys
// (docker/valkey/start.sh; threat model VK-1). The cache is never a source
// of truth: every call is short and bounded, and a failure only means
// "load from the database" for the caller (AuthContextCache).

/** Where and as whom the API reaches Valkey. */
export interface ValkeyCacheSettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly tls: boolean;
}

/** Longest wait for one cache command before the caller falls back to the database. */
const COMMAND_TIMEOUT_MS = 500;

/** CacheStore and rate-limit counters on Valkey. */
export class ValkeyCacheStore implements CacheStore, CounterStore {
  private readonly client: Redis;

  constructor(settings: ValkeyCacheSettings) {
    this.client = new Redis({
      host: settings.host,
      port: settings.port,
      username: settings.username,
      password: settings.password,
      ...(settings.tls ? { tls: {} } : {}),
      // Connect on first use, fail fast instead of queueing: a slow cache
      // must never hold a request (the caller loads from the database).
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: COMMAND_TIMEOUT_MS,
      connectTimeout: 2_000,
    });
    // Errors surface on the commands; without a listener ioredis would also
    // print every reconnect error as unhandled.
    this.client.on('error', () => undefined);
  }

  async get(key: CacheKey): Promise<string | null> {
    await this.connect();
    return this.client.get(key);
  }

  async set(key: CacheKey, value: string, ttlMs: number): Promise<void> {
    await this.connect();
    await this.client.set(key, value, 'PX', Math.max(1, Math.trunc(ttlMs)));
  }

  async delete(key: CacheKey): Promise<void> {
    await this.connect();
    await this.client.del(key);
  }

  /**
   * INCR and, only for a new key, PEXPIRE NX in one MULTI, so a counter
   * always expires and a later hit never extends its window.
   */
  async increment(key: CacheKey, ttlMs: number): Promise<CounterHit> {
    await this.connect();
    const replies = await this.client
      .multi()
      .incr(key)
      .pexpire(key, Math.max(1, Math.trunc(ttlMs)), 'NX')
      .exec();
    const [error, count] = replies?.[0] ?? [new Error('no reply'), null];
    if (error !== null || typeof count !== 'number') {
      throw new Error('the rate-limit counter did not answer');
    }
    return { count };
  }

  /** Closes the connection (application shutdown). */
  async close(): Promise<void> {
    if (this.client.status === 'ready') await this.client.quit();
    else this.client.disconnect();
  }

  private connecting: Promise<void> | undefined;

  /** One connection attempt at a time; a failed one is retried by the next call. */
  private async connect(): Promise<void> {
    if (this.client.status !== 'wait' && this.client.status !== 'end') return;
    this.connecting ??= this.client.connect().finally(() => {
      this.connecting = undefined;
    });
    await this.connecting;
  }
}
