import { Controller, Get, Header, Inject, Param, Query } from '@nestjs/common';
import {
  catalogSearchWords,
  PublicCatalogEntryDetailSchema,
  PublicCatalogEntryParamsSchema,
  PublicCatalogFiltersSchema,
  PublicCatalogPageSchema,
  PublicCatalogQuerySchema,
  splitCatalogList,
  type CatalogDeliveryMode,
  type CatalogProgramLevel,
  type PublicCatalogEntryDetail,
  type PublicCatalogFilters,
  type PublicCatalogPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  PublicRoute,
  decodeIdCursor,
  type DatabaseClients,
} from '../../../../platform/index.js';
import {
  listPublicCatalog,
  readPublicCatalogEntry,
  readPublicCatalogFilters,
} from '../application/public-catalog.js';

// The public program catalog (Milestone 1 task 22; CMS-ADM-01, HEF-03;
// milestone Decisions 16). No sign-in: the routes are @PublicRoute() and
// read only published entries (since task 22c from the public read model
// admissions.public_catalog_listings) on the read-only pool, with no
// person and no tenant in the context. Pages are keyset pages of at most
// 20 entries (a larger `limit` is refused with 400), because each entry
// is checked against the enrollment gate; the PublicCatalogGuard caps the
// requests computed at once (503 `admissions.catalog_busy`) and reuses
// built entries for a minute. The answers are public and the same for
// every caller, so shared caches may keep them for five minutes: a
// withdrawn entry or an expired authorization leaves the catalog within
// that time. Task 22b adds the filters (level, subject, delivery mode and
// words of the program name, allow-listed by the contract and applied in
// the database before paging) and GET /v1/public/catalog/filters, the
// markets and subjects the filters offer, under the same guard and cache
// header.
// TODO(M1-12): the WAF rate rule for anonymous `/v1/public/catalog*` callers
// must be live before these routes are exposed on staging (milestone rule:
// public routes open only behind the edge rate limits).

/** Query of GET /v1/public/catalog. */
export class PublicCatalogQueryDto extends createZodDto(PublicCatalogQuerySchema) {}
/** Path of GET /v1/public/catalog/{entryId}. */
export class PublicCatalogEntryParamsDto extends createZodDto(PublicCatalogEntryParamsSchema) {}

/** Shared caches may keep a public answer for five minutes. */
const PUBLIC_CACHE = 'public, max-age=300';

/** The public catalog. */
@Controller('public/catalog')
export class PublicCatalogController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @PublicRoute()
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiRoute({
    summary: 'The published program catalog (keyset pages of at most 20 entries)',
    status: 200,
    response: PublicCatalogPageSchema,
    errors: [503],
  })
  list(@Query() query: PublicCatalogQueryDto): Promise<PublicCatalogPage> {
    const levels = splitCatalogList<CatalogProgramLevel>(query.level);
    const subjects = splitCatalogList(query.subject);
    const modes = splitCatalogList<CatalogDeliveryMode>(query.mode);
    return listPublicCatalog(this.api.reader, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
      ...(query.country === undefined ? {} : { country: query.country }),
      ...(levels === undefined ? {} : { levels }),
      ...(subjects === undefined ? {} : { subjects }),
      ...(modes === undefined ? {} : { modes }),
      ...(query.q === undefined ? {} : { words: catalogSearchWords(query.q) }),
    });
  }

  // Declared before ':entryId'; the entry id is a UUID, so 'filters' never
  // reaches it either way.
  @Get('filters')
  @PublicRoute()
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiRoute({
    summary: 'The markets (countries) and subjects the public catalog filters offer',
    status: 200,
    response: PublicCatalogFiltersSchema,
    errors: [503],
  })
  filters(): Promise<PublicCatalogFilters> {
    return readPublicCatalogFilters(this.api.reader);
  }

  @Get(':entryId')
  @PublicRoute()
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiRoute({
    summary:
      'One published catalog entry with entry criteria, outcomes, courses, fees and deadlines',
    status: 200,
    response: PublicCatalogEntryDetailSchema,
    errors: [404, 503],
  })
  read(@Param() params: PublicCatalogEntryParamsDto): Promise<PublicCatalogEntryDetail> {
    return readPublicCatalogEntry(this.api.reader, params.entryId);
  }
}
