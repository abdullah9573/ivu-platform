import type { ScopeReplayGuard } from '../auth/scope-replay-guard.js';

/** Token ids claimed in memory, for tests; `failing` makes every claim throw. */
export class MemoryScopeReplayGuard implements ScopeReplayGuard {
  readonly claimed = new Set<string>();
  failing = false;

  claimOnce(tokenId: string): Promise<boolean> {
    if (this.failing) return Promise.reject(new Error('guard down'));
    if (this.claimed.has(tokenId)) return Promise.resolve(false);
    this.claimed.add(tokenId);
    return Promise.resolve(true);
  }
}
