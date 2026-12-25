import type { QuotaCounter } from '../model-calls/application/ports.js';

/** An in-memory QuotaCounter for tests; `failing` makes every call throw. */
export class MemoryQuotaCounter implements QuotaCounter {
  readonly values = new Map<string, number>();
  failing = false;

  add(key: string, amount: number): Promise<number> {
    if (this.failing) return Promise.reject(new Error('counter down'));
    const total = (this.values.get(key) ?? 0) + amount;
    this.values.set(key, total);
    return Promise.resolve(total);
  }

  read(key: string): Promise<number> {
    if (this.failing) return Promise.reject(new Error('counter down'));
    return Promise.resolve(this.values.get(key) ?? 0);
  }
}
