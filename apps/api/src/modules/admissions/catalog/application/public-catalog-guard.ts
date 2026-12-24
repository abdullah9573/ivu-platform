import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { PublicCatalogEntry, PublicCatalogFilters } from '@ivu/contracts';
import type { IntakeFacts } from '../../../sis/index.js';

// The cost wall and cache of the anonymous public catalog (Milestone 1 task
// 22 and 22b), split from public-catalog.ts, which builds what it caches.

const logger = new Logger('PublicCatalog');

/** The oldest filters answer served while a refresh runs or after it failed (task 22b). */
export const FILTERS_MAX_STALE_MS = 10 * 60_000;
/** No new filters refresh starts this long after a failed one (task 22b). */
export const FILTERS_RETRY_MS = 10_000;

/** Built public entries are reused this long (and never longer than the HTTP cache). */
export const PUBLIC_CATALOG_CACHE_MS = 60_000;
/** Public catalog requests computed at once per API process. */
export const PUBLIC_CATALOG_MAX_IN_FLIGHT = 8;
const CACHE_MAX_ENTRIES = 2_000;

/**
 * The cost wall of the anonymous catalog until the edge rate limit exists
 * (security and domain review of task 22; TODO(M1-12): the WAF rate rule
 * for `/v1/public/catalog*` must be live before the route is exposed on
 * staging). Each entry costs a few short transactions (gate, recognition,
 * fees), so this guard: (1) answers 503 `admissions.catalog_busy` when too
 * many public requests are being computed in this process, so anonymous
 * traffic cannot take every connection of the reader pool; (2) reuses an
 * entry's built view for a minute, so repeated pages and cursors cost one
 * read of the read model each. A withdrawn or expired entry leaves the list at once
 * (the read model drops it in the withdrawing transaction, and every read
 * keeps to the window); a gate change shows within the cache time.
 */
export class PublicCatalogGuard {
  private inFlight = 0;
  private readonly cache = new Map<string, { readonly until: number; readonly built?: Built }>();
  private filters:
    | { readonly until: number; readonly builtAt: number; readonly value: PublicCatalogFilters }
    | undefined;
  private filtersRefresh: Promise<PublicCatalogFilters> | undefined;
  private filtersRetryAt = 0;

  constructor(
    private readonly options: {
      readonly cacheMs: number;
      readonly maxInFlight: number;
    } = { cacheMs: PUBLIC_CATALOG_CACHE_MS, maxInFlight: PUBLIC_CATALOG_MAX_IN_FLIGHT },
  ) {}

  /** Runs `work` if there is room, else answers 503. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.options.maxInFlight) {
      throw new ServiceUnavailableException({ code: 'admissions.catalog_busy' });
    }
    this.inFlight += 1;
    try {
      return await work();
    } finally {
      this.inFlight -= 1;
    }
  }

  /** A cached view of an entry row, if still fresh. */
  cached(key: string, now: Date): { readonly built?: Built } | undefined {
    const hit = this.cache.get(key);
    if (hit === undefined || hit.until <= now.getTime()) return undefined;
    return hit;
  }

  /**
   * The answer of the filters route (task 22b), refreshed by one shared
   * rebuild at a time (single flight, security review of task 22b):
   * - a fresh answer is returned at once;
   * - a stale one (younger than FILTERS_MAX_STALE_MS) is returned at once
   *   while one rebuild runs in the background;
   * - otherwise callers wait for the shared rebuild and get its error.
   * The cache time starts when the rebuild ends, so a slow rebuild still
   * caches. A failed rebuild is logged with a fixed code (never an
   * unhandled rejection, which would end the process) and no new rebuild
   * starts for FILTERS_RETRY_MS: until then a caller gets the stale answer,
   * or 503 `admissions.catalog_busy` when there is none.
   */
  async filtersAnswer(
    now: () => Date,
    rebuild: () => Promise<PublicCatalogFilters>,
  ): Promise<PublicCatalogFilters> {
    const at = now().getTime();
    const kept = this.filters;
    if (kept !== undefined && kept.until > at) return kept.value;
    const stale =
      kept !== undefined && at - kept.builtAt < FILTERS_MAX_STALE_MS ? kept.value : undefined;
    if (this.filtersRefresh === undefined) {
      if (at < this.filtersRetryAt) {
        if (stale !== undefined) return stale;
        throw new ServiceUnavailableException({ code: 'admissions.catalog_busy' });
      }
      const refresh = this.run(rebuild)
        .then((value) => {
          if (this.options.cacheMs > 0) {
            const builtAt = now().getTime();
            this.filters = { until: builtAt + this.options.cacheMs, builtAt, value };
          }
          return value;
        })
        .finally(() => {
          this.filtersRefresh = undefined;
        });
      // Handled at once: a failure keeps the stale answer and starts the
      // back-off; callers that wait still get the error through `refresh`.
      refresh.catch(() => {
        this.filtersRetryAt = now().getTime() + FILTERS_RETRY_MS;
        logger.warn('admissions.catalog_filters_refresh_failed');
      });
      this.filtersRefresh = refresh;
    }
    return stale ?? this.filtersRefresh;
  }

  /** Keeps a view (or "not shown") of an entry row for the cache time. */
  keep(key: string, now: Date, built: Built | undefined): void {
    if (this.options.cacheMs <= 0) return;
    if (this.cache.size >= CACHE_MAX_ENTRIES) this.cache.clear();
    this.cache.set(key, {
      until: now.getTime() + this.options.cacheMs,
      ...(built === undefined ? {} : { built }),
    });
  }
}

/** The process-wide guard of the public routes. */
export const PUBLIC_CATALOG_GUARD = new PublicCatalogGuard();

/** A public catalog entry and the facts its detail page reuses. */
export interface Built {
  readonly entry: PublicCatalogEntry;
  readonly intake: IntakeFacts;
}
