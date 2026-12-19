import type { CacheKey } from '../cache-keys.js';
import type { CacheStore, CounterHit, CounterStore } from '../cache-store.js';

/**
 * An in-process cache with an injected clock, for tests only.
 */
export class MemoryCacheStore implements CacheStore, CounterStore {
  private readonly entries = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  get(key: CacheKey): Promise<string | null> {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.expiresAt <= this.now().getTime()) {
      this.entries.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(entry.value);
  }

  set(key: CacheKey, value: string, ttlMs: number): Promise<void> {
    this.entries.set(key, { value, expiresAt: this.now().getTime() + Math.max(1, ttlMs) });
    return Promise.resolve();
  }

  delete(key: CacheKey): Promise<void> {
    this.entries.delete(key);
    return Promise.resolve();
  }

  increment(key: CacheKey, ttlMs: number): Promise<CounterHit> {
    const now = this.now().getTime();
    const entry = this.entries.get(key);
    const live = entry !== undefined && entry.expiresAt > now;
    const count = (live ? Number(entry.value) : 0) + 1;
    this.entries.set(key, {
      value: String(count),
      expiresAt: live ? entry.expiresAt : now + Math.max(1, ttlMs),
    });
    return Promise.resolve({ count });
  }

  /** Test helper: the raw stored value, to simulate tampering. */
  peek(key: CacheKey): string | undefined {
    return this.entries.get(key)?.value;
  }

  /** Test helper: overwrite the raw value, as an attacker with Valkey access could. */
  poke(key: CacheKey, value: string): void {
    const entry = this.entries.get(key);
    this.entries.set(key, { value, expiresAt: entry?.expiresAt ?? Number.MAX_SAFE_INTEGER });
  }
}
