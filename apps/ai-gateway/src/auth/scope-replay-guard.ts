/** The injection token of the scope replay guard. */
export const SCOPE_REPLAY_GUARD = Symbol('SCOPE_REPLAY_GUARD');

/**
 * Accepts each scope token id once (commit review of task 18a): a token
 * seen before is a replay and is refused, even within its 60 seconds. The
 * Valkey guard in the app, a memory guard in tests; a failure refuses the
 * call (fail closed).
 */
export interface ScopeReplayGuard {
  /** True the first time `tokenId` is claimed; false for a replay. */
  claimOnce(tokenId: string, ttlMs: number): Promise<boolean>;
}
