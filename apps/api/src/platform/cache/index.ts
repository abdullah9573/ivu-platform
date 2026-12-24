// Public entry point of platform/cache (threat model VK-1, VK-3; Milestone 0
// task 13): the one cache-key helper, the cache port and its Valkey adapter.
export {
  principalCacheKey,
  rateLimitKey,
  webhookRateLimitKey,
  letterVerificationRateKey,
  webhookRefusalKey,
  API_CACHE_PREFIX,
  CacheKeyError,
} from './cache-keys.js';
export type { CacheKey, CachePurpose, RateLimitSubject } from './cache-keys.js';
export type { CacheStore, CounterHit, CounterStore } from './cache-store.js';
export { ValkeyCacheStore } from './valkey-cache-store.js';
export type { ValkeyCacheSettings } from './valkey-cache-store.js';
