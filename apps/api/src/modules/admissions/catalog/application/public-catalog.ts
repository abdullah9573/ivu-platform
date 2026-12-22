import { ServiceUnavailableException } from '@nestjs/common';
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
import { catalogGateRequest, catalogVisibility } from '../domain/catalog-rules.js';
import {
  findProgramVersionIds,
  hasProgramFilter,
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
// signing in. It lists the entries published now (the definers
// admissions.published_catalog_entries() and published_catalog_entry(),
// owned by fn_admissions_catalog: published rows only, no tenant scope) and
// for each one asks the enrollment gate, without a refusal audit (a page
// view is not a sale), whether its sale is allowed in its market now:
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
// tenant): nothing here can read a tenant-owned row except through the
// definers. Fees are the approved student-facing prices in force today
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

const PUBLISHED_COLUMNS = sql`e.id::text, e.tenant_id::text, e.program_version_id::text,
  e.intake_id::text, e.country_code, e.delivery_mode,
  e.program_authorization_id::text,
  (extract(epoch FROM e.published_from) * 1000)::float8 AS published_from_ms,
  (extract(epoch FROM e.published_to) * 1000)::float8 AS published_to_ms`;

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
 * definer read each. A withdrawn or expired entry leaves the list at once
 * (the definer reads it live); a gate change shows within the cache time.
 */
export class PublicCatalogGuard {
  private inFlight = 0;
  private readonly cache = new Map<string, { readonly until: number; readonly built?: Built }>();
  private filters: { readonly until: number; readonly value: PublicCatalogFilters } | undefined;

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

  /** The cached answer of the filters route, if still fresh (task 22b). */
  cachedFilters(now: Date): PublicCatalogFilters | undefined {
    const hit = this.filters;
    return hit === undefined || hit.until <= now.getTime() ? undefined : hit.value;
  }

  /** Keeps the answer of the filters route for the cache time. */
  keepFilters(now: Date, value: PublicCatalogFilters): void {
    if (this.options.cacheMs <= 0) return;
    this.filters = { until: now.getTime() + this.options.cacheMs, value };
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

/** The public view of one published row, or undefined when it is not shown. */
async function build(
  db: Database,
  row: PublishedRow,
  facts: PageFacts,
  now: Date,
): Promise<Built | undefined> {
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
  if (!visibility.shown) return undefined;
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
      // Only while the gate allows the sale under the published authorization (HEF-03).
      recognition: recognition ?? null,
      fees,
    },
  };
}

/** build() through the guard's cache, keyed by everything the row says. */
async function cachedBuild(
  db: Database,
  guard: PublicCatalogGuard,
  row: PublishedRow,
  facts: () => Promise<PageFacts>,
  now: Date,
): Promise<Built | undefined> {
  const key = [
    row.id,
    row.program_authorization_id,
    row.published_from_ms,
    row.published_to_ms ?? '',
  ].join('|');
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

/** The published rows of one filtered keyset page (limit + 1 rows, for the cursor). */
async function searchRows(
  db: Database,
  query: PublicCatalogListQuery,
  programVersions: readonly string[] | null,
): Promise<PublishedRow[]> {
  return catalogRead(db, PUBLIC_CONTEXT, async (tx) => {
    const result = await tx.execute<PublishedRow>(
      sql`SELECT ${PUBLISHED_COLUMNS}
            FROM admissions.search_published_catalog_entries(
                   ${query.country ?? null}::text,
                   ${programVersions === null ? null : `{${programVersions.join(',')}}`}::uuid[],
                   ${query.modes === undefined ? null : `{${query.modes.join(',')}}`}::text[],
                   ${query.afterId ?? null}::uuid, ${query.limit + 1}::int) e`,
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

/** Rows of one market checked for the markets list before it is left out (task 22b). */
export const MARKET_SCAN_ROWS = 100;
const MARKET_SCAN_PAGE = 20;

/**
 * True when the public list shows at least one entry of the country now:
 * the same visibility rule as the list (the enrollment gate, task 22),
 * through the same cache. At most MARKET_SCAN_ROWS rows are checked, so a
 * market whose first rows are all hidden is left out (fail closed: the
 * filter never offers a market it has not confirmed).
 */
async function marketShown(
  db: Database,
  guard: PublicCatalogGuard,
  country: string,
  at: Date,
): Promise<boolean> {
  let afterId: string | undefined;
  for (let scanned = 0; scanned < MARKET_SCAN_ROWS; scanned += MARKET_SCAN_PAGE) {
    const rows = (
      await searchRows(
        db,
        { limit: MARKET_SCAN_PAGE, country, ...(afterId === undefined ? {} : { afterId }) },
        null,
      )
    ).slice(0, MARKET_SCAN_PAGE);
    let facts: Promise<PageFacts> | undefined;
    const pageFactsOnce = (): Promise<PageFacts> => (facts ??= pageFacts(db, rows));
    for (const row of rows) {
      if ((await cachedBuild(db, guard, row, pageFactsOnce, at)) !== undefined) return true;
    }
    if (rows.length < MARKET_SCAN_PAGE) return false;
    afterId = rows.at(-1)!.id;
  }
  return false;
}

/**
 * What the public catalogue's filters offer (task 22b): the countries with
 * an entry the public list shows now, and HQ's subjects that a program
 * belongs to. Built at most once a cache time per process.
 */
export async function readPublicCatalogFilters(
  db: Database,
  now: Clock = () => new Date(),
  guard: PublicCatalogGuard = PUBLIC_CATALOG_GUARD,
): Promise<PublicCatalogFilters> {
  return guard.run(async () => {
    const at = now();
    const hit = guard.cachedFilters(at);
    if (hit !== undefined) return hit;
    const published = await catalogRead(db, PUBLIC_CONTEXT, async (tx) => {
      const result = await tx.execute<{ country_code: string }>(
        sql`SELECT c.country_code FROM admissions.published_catalog_countries() c`,
      );
      return result.rows.map((row) => row.country_code);
    });
    const countries: string[] = [];
    for (const country of published) {
      if (await marketShown(db, guard, country, at)) countries.push(country);
    }
    const subjects = await catalogRefusalsMapped(() => readProgramSubjects(db, PUBLIC_CONTEXT));
    const filters = { countries, subjects };
    guard.keepFilters(at, filters);
    return filters;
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
            FROM admissions.published_catalog_entry(${entryId}::uuid) e`,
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
