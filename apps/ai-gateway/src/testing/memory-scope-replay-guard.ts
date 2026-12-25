import type { ScopeReplayGuard } from '../auth/scope-replay-guard.js';

/** Token ids claimed in memory, for tests; `failing` makes every claim throw. */
export class MemoryScopeReplayGuard implements ScopeReplayGuard {
  readonly claimed = new Set<string>();
  failing = false;
  /** The keep time of the last claim, in milliseconds. */
  lastTtlMs: number | undefined;

  claimOnce(tokenId: string, ttlMs: number): Promise<boolean> {
    this.lastTtlMs = ttlMs;
    if (this.failing) return Promise.reject(new Error('guard down'));
    if (this.claimed.has(tokenId)) return Promise.resolve(false);
    this.claimed.add(tokenId);
    return Promise.resolve(true);
  }
}
