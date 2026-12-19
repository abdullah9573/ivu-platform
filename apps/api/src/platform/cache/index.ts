// Public entry point of platform/cache (threat model VK-1, VK-3; Milestone 0
// task 13): the one cache-key helper, the cache port and its Valkey adapter.
export { principalCacheKey, API_CACHE_PREFIX, CacheKeyError } from './cache-keys.js';
export type { CacheKey, CachePurpose } from './cache-keys.js';
export type { CacheStore } from './cache-store.js';
export { ValkeyCacheStore } from './valkey-cache-store.js';
export type { ValkeyCacheSettings } from './valkey-cache-store.js';
