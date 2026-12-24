import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type {
  CatalogDeliveryMode,
  PublicCatalogEntry,
  PublicCatalogEntryDetail,
  PublicCatalogFilters,
  PublicCatalogPage,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { encodeIdCursor, type Database } from '../../../../platform/index.js';
import { previewEnrollmentGate, readAuthorizationRecognition } from '../../../compliance/index.js';
import { readCatalogFees } from '../../../finance/index.js';
import { readIntakeFacts, readSessionDates, type IntakeFacts } from '../../../sis/index.js';
import {
  catalogGateRequest,
  catalogVisibility,
  type CatalogVisibility,
} from '../domain/catalog-rules.js';
import {
  findProgramVersionIds,
  hasProgramFilter,
  MAX_FILTERED_PROGRAM_VERSIONS,
  readProgramPageFacts,
  readProgramSubjects,
  readProgramVersionFacts,
  type ProgramFilter,
  type ProgramVersionFacts,
} from '../infrastructure/program-facts.js';
import {
  PUBLIC_CONTEXT,
  catalogRead,
  catalogRefusalsMapped,
  iso,
  notFound,
} from './catalog-access.js';
import type { Clock } from './catalog-entries.js';

// The public program catalog (Milestone 1 task 22; CMS-ADM-01, HEF-03,
// REG-01, REG-02; milestone Decisions 16). Anyone may read it, without
// signing in. It lists the entries published now from the public catalog
// read model admissions.public_catalog_listings (task 22c, option A of PR
// #87: published entries only, no tenant scope, kept in step with
// admissions.catalog_entries by a trigger in the same transaction, with the
// search indexes a tenant table may not have, D3) and for each one asks the
// enrollment gate, without a refusal audit (a page view is not a sale),
// whether its sale is allowed in its market now:
//
// - allowed under the authorization the entry was published with: shown
//   open (closed once the intake's deadline passed), with that
//   authorization's awarding body and recognition notes, word for word and
//   nothing else about recognition (HEF-03);
// - allowed only under another authorization (it was replaced): shown, not
//   open, without recognition text, until staff publish a new entry;
// - authorized for the market but not right now (expired, not yet valid,
//   not fully signed, or a retired version): shown, not open, without
//   recognition text (Decisions 16);
// - anything else, a program not authorized for the market's country, an
//   unapproved country, a franchise that may not recruit: never shown.
//
// Every other module's facts come through its module interface or, for
// curriculum (no module yet), a direct read of the reference tables, each
// in a transaction of its own (D9), in the public context (no person, no
// tenant): nothing here reads a tenant-owned row, only the read model and
// the public definers. Fees are the approved student-facing prices in force today
// (finance.catalog_fee_items()).

interface PublishedRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  program_version_id: string;
  intake_id: string;
  country_code: string;
  delivery_mode: CatalogDeliveryMode;
  program_authorization_id: string;
  published_from_ms: number;
  published_to_ms: number | null;
}

const PUBLISHED_COLUMNS = sql`l.entry_id::text AS id, l.tenant_id::text,
  l.program_version_id::text, l.intake_id::text, l.country_code, l.delivery_mode,
  l.program_authorization_id::text,
  (extract(epoch FROM l.published_from) * 1000)::float8 AS published_from_ms,
  (extract(epoch FROM l.published_to) * 1000)::float8 AS published_to_ms`;

/** Listings published now: the window, read with the database's clock (task 22c). */
const LISTED_NOW = sql`l.published_from <= now() AND (l.published_to IS NULL OR l.published_to > now())`;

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
interface Built {
  readonly entry: PublicCatalogEntry;
  readonly intake: IntakeFacts;
}

/** Facts read once per request, shared by the entries of a page. */
interface PageFacts {
  readonly intakes: ReadonlyMap<string, IntakeFacts>;
  readonly programs: ReadonlyMap<string, ProgramVersionFacts>;
}

async function pageFacts(db: Database, rows: readonly PublishedRow[]): Promise<PageFacts> {
  const [intakes, programs] = await Promise.all([
    catalogRefusalsMapped(() =>
      readIntakeFacts(db, PUBLIC_CONTEXT, [...new Set(rows.map((row) => row.intake_id))]),
    ),
    catalogRefusalsMapped(() =>
      readProgramVersionFacts(db, PUBLIC_CONTEXT, [
        ...new Set(rows.map((row) => row.program_version_id)),
      ]),
    ),
  ]);
  return { intakes, programs };
}

/** The gate's view of a row: whether the public list shows it, and how. */
async function visibilityOf(
  db: Database,
  row: PublishedRow,
  facts: PageFacts,
  now: Date,
): Promise<
  | {
      readonly intake: IntakeFacts;
      readonly program: ProgramVersionFacts;
      readonly visibility: Extract<CatalogVisibility, { readonly shown: true }>;
    }
  | undefined
> {
  const intake = facts.intakes.get(row.intake_id);
  const program = facts.programs.get(row.program_version_id);
  // A dangling loose reference is never shown (fail closed, D9).
  if (intake === undefined || program === undefined) return undefined;
  if (intake.programVersionId !== row.program_version_id) return undefined;
  const decision = await catalogRefusalsMapped(() =>
    previewEnrollmentGate(
      db,
      PUBLIC_CONTEXT,
      catalogGateRequest({
        tenantId: row.tenant_id,
        programVersionId: row.program_version_id,
        countryCode: row.country_code,
        deliveryMode: row.delivery_mode,
      }),
    ),
  );
  const visibility = catalogVisibility(
    decision,
    row.program_authorization_id,
    intake.applicationDeadline,
    now,
  );
  return visibility.shown ? { intake, program, visibility } : undefined;
}

/** The public view of one published row, or undefined when it is not shown. */
async function build(
  db: Database,
  row: PublishedRow,
  facts: PageFacts,
  now: Date,
): Promise<Built | undefined> {
  const seen = await visibilityOf(db, row, facts, now);
  if (seen === undefined) return undefined;
  const { intake, program, visibility } = seen;
  const authorizationId = visibility.programAuthorizationId;
  const recognition =
    authorizationId === null
      ? undefined
      : await catalogRefusalsMapped(() =>
          readAuthorizationRecognition(db, PUBLIC_CONTEXT, authorizationId),
        );
  const fees = await catalogRefusalsMapped(() =>
    readCatalogFees(db, PUBLIC_CONTEXT, {
      tenantId: row.tenant_id,
      programId: program.programId,
      intakeId: row.intake_id,
      on: now.toISOString().slice(0, 10),
    }),
  );
  return {
    intake,
    entry: {
      id: row.id,
      tenantId: row.tenant_id,
      title: program.name,
      program: {
        programVersionId: program.programVersionId,
        code: program.code,
        name: program.name,
        level: program.level,
        subject: program.subject,
      },
      catalogVersion: program.versionNo,
      effectiveFrom: program.effectiveFrom,
      publishedFrom: iso(row.published_from_ms),
      publishedTo: row.published_to_ms === null ? null : iso(row.published_to_ms),
      countryCode: row.country_code,
      deliveryMode: row.delivery_mode,
      durationMonths: program.durationMonths,
      totalCreditsX100: program.totalCreditsX100,
      creditType: program.creditType,
      intake: {
        intakeId: intake.intakeId,
        sessionName: intake.sessionName,
        startsOn: intake.startsOn,
        endsOn: intake.endsOn,
        applicationDeadline: intake.applicationDeadline.toISOString(),
      },
      openForApplications: visibility.open,
      closedReason: visibility.closedReason,
      // Only while the gate allows the sale under the published authorization
      // (HEF-03), and only the two texts the public sees: the reader also
      // returns the program id (task 31's checkout check), which the strict
      // response schema refuses (found by the task 68 journey: every listed
      // entry answered 500).
      recognition:
        recognition === undefined
          ? null
          : {
              awardingBody: recognition.awardingBody,
              recognitionNotes: recognition.recognitionNotes,
            },
      fees,
    },
  };
}

/** The guard's cache key of a row: everything the row says. */
function entryCacheKey(row: PublishedRow): string {
  return [
    row.id,
    row.program_authorization_id,
    row.published_from_ms,
    row.published_to_ms ?? '',
  ].join('|');
}

/** build() through the guard's cache, keyed by everything the row says. */
async function cachedBuild(
  db: Database,
  guard: PublicCatalogGuard,
  row: PublishedRow,
  facts: () => Promise<PageFacts>,
  now: Date,
): Promise<Built | undefined> {
  const key = entryCacheKey(row);
  const hit = guard.cached(key, now);
  if (hit !== undefined) return hit.built;
  const built = await build(db, row, await facts(), now);
  guard.keep(key, now, built);
  return built;
}

/**
 * A public catalog list query (task 22b filters). Values within a filter
 * are OR-ed, the filters AND-ed. Level, subject and words are curriculum
 * facts, resolved to program versions before the entries are read.
 */
export interface PublicCatalogListQuery extends ProgramFilter {
  readonly limit: number;
  readonly afterId?: string;
  readonly country?: string;
  readonly modes?: readonly CatalogDeliveryMode[];
}

/**
 * One page of the public catalog, in entry id order. The cursor follows the
 * rows read, so an entry hidden by the gate makes a page shorter but never
 * skips or repeats one. The filters run in the database before paging
 * (task 22b), so a page never hides a match that a later page would hold.
 */
export async function listPublicCatalog(
  db: Database,
  query: PublicCatalogListQuery,
  now: Clock = () => new Date(),
  guard: PublicCatalogGuard = PUBLIC_CATALOG_GUARD,
): Promise<PublicCatalogPage> {
  return guard.run(() => listPage(db, query, now(), guard));
}

/**
 * The published rows of one filtered keyset page (limit + 1 rows, for the
 * cursor), from the read model (task 22c): each filter has an index ending
 * in the entry id (public_catalog_listings_{program,country,mode}_idx), so
 * the search never scans the tenant table. The bounds of task 22b hold
 * here: the contract allow-lists the values, and at most
 * MAX_FILTERED_PROGRAM_VERSIONS versions and one page plus one row reach
 * the query.
 */
async function searchRows(
  db: Database,
  query: PublicCatalogListQuery,
  programVersions: readonly string[] | null,
): Promise<PublishedRow[]> {
  if (programVersions !== null && programVersions.length > MAX_FILTERED_PROGRAM_VERSIONS) {
    throw new BadRequestException({ code: 'admissions.filter_too_broad' });
  }
  const conditions = [LISTED_NOW];
  if (query.country !== undefined) conditions.push(sql`l.country_code = ${query.country}`);
  if (programVersions !== null) {
    conditions.push(sql`l.program_version_id = ANY (${`{${programVersions.join(',')}}`}::uuid[])`);
  }
  if (query.modes !== undefined) {
    conditions.push(sql`l.delivery_mode = ANY (${`{${query.modes.join(',')}}`}::text[])`);
  }
  if (query.afterId !== undefined) conditions.push(sql`l.entry_id > ${query.afterId}::uuid`);
  return catalogRead(db, PUBLIC_CONTEXT, async (tx) => {
    const result = await tx.execute<PublishedRow>(
      sql`SELECT ${PUBLISHED_COLUMNS}
            FROM admissions.public_catalog_listings l
           WHERE ${sql.join(conditions, sql` AND `)}
           ORDER BY l.entry_id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
}

/** The program versions the curriculum filters allow, or null when there is none. */
async function filteredVersions(
  db: Database,
  query: PublicCatalogListQuery,
): Promise<string[] | null> {
  if (!hasProgramFilter(query)) return null;
  return catalogRefusalsMapped(() =>
    findProgramVersionIds(db, PUBLIC_CONTEXT, {
      ...(query.levels === undefined ? {} : { levels: query.levels }),
      ...(query.subjects === undefined ? {} : { subjects: query.subjects }),
      ...(query.words === undefined ? {} : { words: query.words }),
    }),
  );
}

async function listPage(
  db: Database,
  query: PublicCatalogListQuery,
  at: Date,
  guard: PublicCatalogGuard,
): Promise<PublicCatalogPage> {
  const versions = await filteredVersions(db, query);
  // No program matches: no entry can, and no entry is read.
  if (versions !== null && versions.length === 0) return { items: [], nextCursor: null };
  const rows = await searchRows(db, query, versions);
  const pageRows = rows.slice(0, query.limit);
  // Read the shared facts once, and only when an entry is not cached.
  let facts: Promise<PageFacts> | undefined;
  const pageFactsOnce = (): Promise<PageFacts> => (facts ??= pageFacts(db, pageRows));
  const items: PublicCatalogEntry[] = [];
  for (const row of pageRows) {
    const built = await cachedBuild(db, guard, row, pageFactsOnce, at);
    if (built !== undefined) items.push(built.entry);
  }
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
  };
}

/** Rows checked per market or subject before it is left out of the filters (task 22b). */
export const FILTER_SCAN_ROWS = 100;
/** Gate checks one rebuild of the filters answer may make in all (security review of task 22b). */
export const FILTER_SCAN_BUDGET = 1000;
const FILTER_SCAN_PAGE = 20;

/**
 * True when the public list shows at least one entry of the slice (one
 * country, or one subject's program versions) now: the same visibility
 * rule as the list (the enrollment gate, task 22). A row the list built
 * recently is taken from the list's cache; any other row costs one gate
 * check (no fees or recognition) and is not kept, so the scan never evicts
 * the list's entries. At most FILTER_SCAN_ROWS rows per slice and
 * `budget.left` checks in all: a slice not confirmed within them is left
 * out (fail closed: the filters never offer a market or subject they have
 * not confirmed).
 */
async function sliceShown(
  db: Database,
  guard: PublicCatalogGuard,
  slice: { readonly country?: string; readonly programVersions?: readonly string[] },
  at: Date,
  budget: { left: number },
): Promise<boolean> {
  let afterId: string | undefined;
  for (let scanned = 0; scanned < FILTER_SCAN_ROWS; scanned += FILTER_SCAN_PAGE) {
    if (budget.left <= 0) return false;
    const rows = (
      await searchRows(
        db,
        {
          limit: FILTER_SCAN_PAGE,
          ...(slice.country === undefined ? {} : { country: slice.country }),
          ...(afterId === undefined ? {} : { afterId }),
        },
        slice.programVersions ?? null,
      )
    ).slice(0, FILTER_SCAN_PAGE);
    let facts: Promise<PageFacts> | undefined;
    for (const row of rows) {
      const hit = guard.cached(entryCacheKey(row), at);
      if (hit !== undefined) {
        if (hit.built !== undefined) return true;
        continue;
      }
      if (budget.left <= 0) return false;
      budget.left -= 1;
      facts ??= pageFacts(db, rows);
      if ((await visibilityOf(db, row, await facts, at)) !== undefined) return true;
    }
    if (rows.length < FILTER_SCAN_PAGE) return false;
    afterId = rows.at(-1)!.id;
  }
  return false;
}

/**
 * What the public catalogue's filters offer (task 22b): the countries and
 * HQ's subjects with an entry the public list shows now, so the filters
 * never name a market IVU has not opened (SRS section 30) or a subject it
 * does not sell (domain review of task 22b). One shared rebuild at a time
 * per process, at most once a cache time (PublicCatalogGuard.filtersAnswer).
 */
export async function readPublicCatalogFilters(
  db: Database,
  now: Clock = () => new Date(),
  guard: PublicCatalogGuard = PUBLIC_CATALOG_GUARD,
): Promise<PublicCatalogFilters> {
  return guard.filtersAnswer(now, async () => {
    const at = now();
    const published = await catalogRead(db, PUBLIC_CONTEXT, async (tx) => {
      // ISO 3166-1 has fewer than 300 codes, so the list is bounded.
      const result = await tx.execute<{ country_code: string }>(
        sql`SELECT DISTINCT l.country_code FROM admissions.public_catalog_listings l
             WHERE ${LISTED_NOW}
             ORDER BY l.country_code
             LIMIT 300`,
      );
      return result.rows.map((row) => row.country_code);
    });
    const budget = { left: FILTER_SCAN_BUDGET };
    const countries: string[] = [];
    for (const country of published) {
      if (await sliceShown(db, guard, { country }, at, budget)) countries.push(country);
    }
    const candidates = await catalogRefusalsMapped(() => readProgramSubjects(db, PUBLIC_CONTEXT));
    const subjects: { code: string; name: string }[] = [];
    for (const subject of candidates) {
      if (
        await sliceShown(
          db,
          guard,
          { programVersions: subject.programVersionIds.slice(0, MAX_FILTERED_PROGRAM_VERSIONS) },
          at,
          budget,
        )
      ) {
        subjects.push({ code: subject.code, name: subject.name });
      }
    }
    return { countries, subjects };
  });
}

/** One public entry with its program page facts (404 when not shown). */
export async function readPublicCatalogEntry(
  db: Database,
  entryId: string,
  now: Clock = () => new Date(),
  guard: PublicCatalogGuard = PUBLIC_CATALOG_GUARD,
): Promise<PublicCatalogEntryDetail> {
  return guard.run(() => readDetail(db, entryId, now(), guard));
}

async function readDetail(
  db: Database,
  entryId: string,
  at: Date,
  guard: PublicCatalogGuard,
): Promise<PublicCatalogEntryDetail> {
  const rows = await catalogRead(db, PUBLIC_CONTEXT, async (tx) => {
    const result = await tx.execute<PublishedRow>(
      sql`SELECT ${PUBLISHED_COLUMNS}
            FROM admissions.public_catalog_listings l
           WHERE l.entry_id = ${entryId}::uuid AND ${LISTED_NOW}`,
    );
    return result.rows;
  });
  const row = rows[0];
  if (row === undefined) throw notFound();
  const built = await cachedBuild(db, guard, row, () => pageFacts(db, [row]), at);
  if (built === undefined) throw notFound();
  const [page, dates] = await Promise.all([
    catalogRefusalsMapped(() => readProgramPageFacts(db, PUBLIC_CONTEXT, row.program_version_id)),
    catalogRefusalsMapped(() => readSessionDates(db, PUBLIC_CONTEXT, built.intake.sessionId)),
  ]);
  return {
    ...built.entry,
    ...page,
    deadlines: dates.map((date) => ({ kind: date.kind, at: date.at.toISOString() })),
  };
}
