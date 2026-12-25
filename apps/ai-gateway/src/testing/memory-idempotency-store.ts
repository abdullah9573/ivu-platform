import type { IdempotencyClaim, IdempotencyStore } from '../model-calls/application/ports.js';

/** In-memory idempotency keys, for tests; `failing` makes every call throw. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly entries = new Map<string, { hash: string; runId: string | null }>();
  failing = false;

  claim(scope: string, requestHash: string): Promise<IdempotencyClaim> {
    if (this.failing) return Promise.reject(new Error('store down'));
    const entry = this.entries.get(scope);
    if (entry === undefined) {
      this.entries.set(scope, { hash: requestHash, runId: null });
      return Promise.resolve({ status: 'claimed' });
    }
    if (entry.hash !== requestHash) return Promise.resolve({ status: 'mismatch' });
    return Promise.resolve(
      entry.runId === null ? { status: 'in_progress' } : { status: 'replayed', runId: entry.runId },
    );
  }

  complete(scope: string, requestHash: string, runId: string): Promise<void> {
    this.entries.set(scope, { hash: requestHash, runId });
    return Promise.resolve();
  }

  release(scope: string): Promise<void> {
    this.entries.delete(scope);
    return Promise.resolve();
  }
}
