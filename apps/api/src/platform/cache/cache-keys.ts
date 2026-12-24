import { createHash } from 'node:crypto';
import type { PersonPrincipal } from '../auth/principal.js';

// The one cache-key helper (threat model VK-3; architecture 01 section 7;
// Milestone 0 task 13). A cache key without a principal or tenant part
// would hand one tenant's data to another, so every key is built here from
// the verified caller, never from request input, and a raw key string
// cannot reach the cache: CacheStore methods take only the branded CacheKey
// type that this file creates, and ESLint bans literals starting with
// `ivu:` everywhere else.
//
// Keys live under `ivu:api:`, the only prefix the API's Valkey ACL user
// may touch (docker/valkey/start.sh, threat model VK-1).

declare const cacheKeyBrand: unique symbol;

/** A cache key built by this helper. Not constructible elsewhere without a cast. */
export type CacheKey = string & { readonly [cacheKeyBrand]: true };

/** The prefix of every API cache key (the Valkey ACL key pattern). */
export const API_CACHE_PREFIX = 'ivu:api:';

/** What a key is for; one entry per cached thing, versioned. */
export type CachePurpose =
  | 'authz-context-v2'
  | 'rate-limit-v1'
  | 'webhook-rate-v1'
  | 'webhook-refusals-v1'
  | 'letter-verify-rate-v1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thrown when a key part is not what the helper expects. */
export class CacheKeyError extends Error {
  override readonly name = 'CacheKeyError';
}

/**
 * The key of a person's cached auth context: the person and a hash of the
 * session ID, so each session has its own entry and the raw session ID
 * never appears in a key listing.
 */
export function principalCacheKey(principal: PersonPrincipal, purpose: CachePurpose): CacheKey {
  if (!UUID.test(principal.personId)) {
    throw new CacheKeyError('the principal has no valid person id');
  }
  const session = createHash('sha256').update(principal.sessionId, 'utf8').digest('base64url');
  return `${API_CACHE_PREFIX}${purpose}:person:${principal.personId}:session:${session}` as CacheKey;
}

/** Whose request counter a rate-limit key holds (task 14, threat model API-7). */
export interface RateLimitSubject {
  /**
   * A signed-in principal (person or service), the tenant a request acts on,
   * or a registrant (a verified identity on the registration route that may
   * have no person yet; Milestone 1 task 2).
   */
  readonly kind: 'person' | 'service' | 'tenant' | 'registrant';
  /**
   * The server-side id: core.persons, core.service_principals or
   * core.tenants; for a registrant, registrantSubjectId() of its identity.
   */
  readonly id: string;
}

/**
 * A stable UUID-shaped id for a verified identity (issuer and subject) that
 * has no person yet: the first 16 bytes of SHA-256 over both, so the raw
 * Keycloak subject never appears in a key (Milestone 1 task 2).
 */
export function registrantSubjectId(issuer: string, subject: string): string {
  const hex = createHash('sha256').update(`${issuer}\n${subject}`, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The key of one rate-limit window: the subject (from the verified caller or
 * the authorized object, never raw request input) and the window's start in
 * epoch milliseconds, so each window has its own counter.
 */
export function rateLimitKey(subject: RateLimitSubject, windowStartMs: number): CacheKey {
  if (
    !['person', 'service', 'tenant', 'registrant'].includes(subject.kind) ||
    !UUID.test(subject.id)
  ) {
    throw new CacheKeyError('a rate-limit subject needs a known kind and a lower-case UUID');
  }
  if (!Number.isSafeInteger(windowStartMs) || windowStartMs < 0) {
    throw new CacheKeyError('a rate-limit window starts at a whole, non-negative millisecond');
  }
  const purpose: CachePurpose = 'rate-limit-v1';
  return `${API_CACHE_PREFIX}${purpose}:${subject.kind}:${subject.id}:${windowStartMs}` as CacheKey;
}

const PROVIDER_CODE = /^[a-z][a-z0-9-]{1,31}$/;
const REFUSAL_REASON = /^[a-z][a-z0-9_]{0,31}$/;

function requireWindow(windowStartMs: number): void {
  if (!Number.isSafeInteger(windowStartMs) || windowStartMs < 0) {
    throw new CacheKeyError('a window starts at a whole, non-negative millisecond');
  }
}

/**
 * The key of one webhook rate-limit window of a payment provider (Milestone
 * 1 task 31; threat model INT-1, AUD-7). A webhook has no verified caller
 * yet, so the counter is per provider route: the provider code comes from
 * the server's own provider list, never from an unchecked path segment.
 */
export function webhookRateLimitKey(provider: string, windowStartMs: number): CacheKey {
  if (!PROVIDER_CODE.test(provider)) throw new CacheKeyError('a provider code is required');
  requireWindow(windowStartMs);
  const purpose: CachePurpose = 'webhook-rate-v1';
  return `${API_CACHE_PREFIX}${purpose}:${provider}:${windowStartMs}` as CacheKey;
}

/**
 * The key of one window of the public enrolment letter check (Milestone 1
 * task 58; CMS-AWARD-03 "rate limits"): the route has no caller, so the
 * counter is one for the route; the edge limit per client (task 12) comes on
 * top.
 */
export function letterVerificationRateKey(windowStartMs: number): CacheKey {
  requireWindow(windowStartMs);
  const purpose: CachePurpose = 'letter-verify-rate-v1';
  return `${API_CACHE_PREFIX}${purpose}:${windowStartMs}` as CacheKey;
}

/**
 * The key of the refused-webhook counter of one provider, reason and window
 * (task 31, AUD-7): refusals are audited aggregated with this count.
 */
export function webhookRefusalKey(
  provider: string,
  reason: string,
  windowStartMs: number,
): CacheKey {
  if (!PROVIDER_CODE.test(provider)) throw new CacheKeyError('a provider code is required');
  if (!REFUSAL_REASON.test(reason)) throw new CacheKeyError('a refusal reason code is required');
  requireWindow(windowStartMs);
  const purpose: CachePurpose = 'webhook-refusals-v1';
  return `${API_CACHE_PREFIX}${purpose}:${provider}:${reason}:${windowStartMs}` as CacheKey;
}
