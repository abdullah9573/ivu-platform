import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CatalogEntryPageSchema,
  CatalogEntryParamsSchema,
  CatalogEntrySchema,
  CatalogTenantParamsSchema,
  CreateCatalogEntryRequestSchema,
  ListCatalogEntriesQuerySchema,
  ListStructureQuerySchema,
  MarketableIntakePageSchema,
  PublishCatalogEntryRequestSchema,
  WithdrawCatalogEntryRequestSchema,
  type CatalogEntry,
  type CatalogEntryPage,
  type MarketableIntakePage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { catalogCaller, catalogWriteRequest } from '../application/catalog-access.js';
import {
  createCatalogEntry,
  listCatalogEntries,
  listMarketableIntakes,
  publishCatalogEntry,
  readCatalogEntry,
  withdrawCatalogEntry,
} from '../application/catalog-entries.js';

// A tenant's catalog entry routes (Milestone 1 task 22; CMS-ADM-01,
// REG-01, REG-02, OPS-02, OPS-10; owner decision on PR #76, 2026-12-22).
// Each route checks its permission on the tenant in the path (OpenFGA
// through the policy guard; a tenant outside the caller's subtree answers
// 404). Drafting is recruitment work: counsellors draft, list and read under
// `admissions.lead.manage` (OPS-02). What the public sees is a public
// claim, so publishing and withdrawing need `admissions.catalog_entry.publish`,
// held by franchise_admin only (OPS-10), who reviews drafts through
// GET .../catalog-review. Publishing runs the enrollment gate. State changes
// need an Idempotency-Key; staff data is not cached.

/** Path of the tenant's catalog routes. */
export class CatalogTenantParamsDto extends createZodDto(CatalogTenantParamsSchema) {}
/** Path of one entry. */
export class CatalogEntryParamsDto extends createZodDto(CatalogEntryParamsSchema) {}
/** Body of POST .../catalog-entries. */
export class CreateCatalogEntryDto extends createZodDto(CreateCatalogEntryRequestSchema) {}
/** Body of POST .../publish. */
export class PublishCatalogEntryDto extends createZodDto(PublishCatalogEntryRequestSchema) {}
/** Body of POST .../withdraw. */
export class WithdrawCatalogEntryDto extends createZodDto(WithdrawCatalogEntryRequestSchema) {}
/** Query of GET .../catalog-entries. */
export class ListCatalogEntriesQueryDto extends createZodDto(ListCatalogEntriesQuerySchema) {}
/** Query of GET .../catalog-intakes. */
export class ListMarketableIntakesQueryDto extends createZodDto(ListStructureQuerySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 2 * 1024;

function afterIdOf(cursor: string | undefined): { afterId?: string } {
  return cursor === undefined ? {} : { afterId: decodeIdCursor(cursor) };
}

/** A tenant's catalog entries. */
@Controller('tenants/:tenantId')
export class CatalogEntriesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('catalog-intakes')
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "HQ's intakes still open for applications, which the tenant may market",
    status: 200,
    response: MarketableIntakePageSchema,
    errors: [403, 404, 503],
  })
  async listIntakes(
    @Param() _params: CatalogTenantParamsDto,
    @Query() query: ListMarketableIntakesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<MarketableIntakePage> {
    const rows = await listMarketableIntakes(
      this.api.reader,
      catalogCaller(principal, authorization),
      { limit: query.limit, ...afterIdOf(query.cursor) },
    );
    const page = pageOf(rows, query.limit);
    return {
      // A program version the curriculum no longer has is never offered.
      items: page.items
        .filter((item) => item.versionNo > 0)
        .map((item) => ({
          intakeId: item.intakeId,
          programVersionId: item.programVersionId,
          programCode: item.programCode,
          programName: item.programName,
          versionNo: item.versionNo,
          sessionName: item.sessionName,
          startsOn: item.startsOn,
          applicationDeadline: item.applicationDeadline,
        })),
      nextCursor: page.nextCursor,
    };
  }

  @Post('catalog-entries')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Draft a catalog entry for an open intake in a market of the tenant',
    status: 201,
    response: CatalogEntrySchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Param() params: CatalogTenantParamsDto,
    @Body() body: CreateCatalogEntryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CatalogEntry>> {
    const request = catalogWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await createCatalogEntry(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.entry);
  }

  @Get('catalog-entries')
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "List the tenant's catalog entries (keyset pages)",
    status: 200,
    response: CatalogEntryPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: CatalogTenantParamsDto,
    @Query() query: ListCatalogEntriesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CatalogEntryPage> {
    const rows = await listCatalogEntries(
      this.api.reader,
      catalogCaller(principal, authorization),
      params.tenantId,
      {
        limit: query.limit,
        ...afterIdOf(query.cursor),
        ...(query.status === undefined ? {} : { status: query.status }),
      },
    );
    return pageOf(rows, query.limit);
  }

  @Get('catalog-entries/:entryId')
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Read one of the tenant's catalog entries",
    status: 200,
    response: CatalogEntrySchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: CatalogEntryParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CatalogEntry> {
    return readCatalogEntry(
      this.api.reader,
      catalogCaller(principal, authorization),
      params.tenantId,
      params.entryId,
    );
  }

  @Get('catalog-review')
  @RequirePermission('admissions.catalog_entry.publish', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The tenant's catalog entries for the publisher's review (keyset pages)",
    status: 200,
    response: CatalogEntryPageSchema,
    errors: [403, 404, 503],
  })
  async review(
    @Param() params: CatalogTenantParamsDto,
    @Query() query: ListCatalogEntriesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CatalogEntryPage> {
    return this.list(params, query, principal, authorization);
  }

  @Post('catalog-entries/:entryId/publish')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('admissions.catalog_entry.publish', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Publish a draft entry once the enrollment gate allows the sale in its market',
    status: 200,
    response: CatalogEntrySchema,
    errors: [403, 404, 409, 422, 503],
  })
  async publish(
    @Param() params: CatalogEntryParamsDto,
    @Body() body: PublishCatalogEntryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CatalogEntry>> {
    const request = catalogWriteRequest(principal, authorization, params.tenantId, idempotency);
    const published = await publishCatalogEntry(this.api.writer, request, params.entryId, body);
    return idempotentResponse(published.outcome, published.entry);
  }

  @Post('catalog-entries/:entryId/withdraw')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('admissions.catalog_entry.publish', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Withdraw a draft or published entry with a reason',
    status: 200,
    response: CatalogEntrySchema,
    errors: [403, 404, 409, 422, 503],
  })
  async withdraw(
    @Param() params: CatalogEntryParamsDto,
    @Body() body: WithdrawCatalogEntryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CatalogEntry>> {
    const request = catalogWriteRequest(principal, authorization, params.tenantId, idempotency);
    const withdrawn = await withdrawCatalogEntry(this.api.writer, request, params.entryId, body);
    return idempotentResponse(withdrawn.outcome, withdrawn.entry);
  }
}
