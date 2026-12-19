import type { CacheKey } from './cache-keys.js';

// The cache port (Valkey in every environment, ElastiCache in AWS; an
// in-memory store in unit tests). Every method takes a CacheKey from the
// one key helper, never a string (threat model VK-3). The cache is never a
// source of truth: a read that fails or returns nothing means "load from
// the database", and callers verify what they read (VK-1).

/** A key-value cache with expiry. */
export interface CacheStore {
  /** The value, or null when absent or expired. */
  get(key: CacheKey): Promise<string | null>;
  /** Stores the value for `ttlMs` milliseconds (at least 1). */
  set(key: CacheKey, value: string, ttlMs: number): Promise<void>;
  delete(key: CacheKey): Promise<void>;
}
