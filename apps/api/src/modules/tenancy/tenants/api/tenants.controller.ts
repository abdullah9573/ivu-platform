import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreateTenantRequestSchema,
  ListTenantsQuerySchema,
  TenantIdParamsSchema,
  TenantPageSchema,
  TenantSchema,
  type Tenant,
  type TenantPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  API_HQ_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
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
import { createTenant, listChildTenants, readTenant } from '../application/tenants.js';
import {
  FORGET_CALLER_CONTEXT,
  TENANCY_CLOCK,
  type ForgetCallerContext,
} from './tenants-tokens.js';

// The tenant routes (Milestone 0 task 14). Each declares its permission rule
// (SEC-02), its request DTOs (strict Zod schemas from @ivu/contracts, API-4)
// and its response contract (checked on the way out and in the OpenAPI
// document). POST /v1/tenants needs an Idempotency-Key (SRS §19, D13) and
// all-tenant scope (D3 rule 1: HQ_TENANT_OBJECT, decided by the policy
// guard); the reads check the tenant object itself, so a tenant outside the
// caller's scope answers 404 (API-2).

/** Body of POST /v1/tenants. */
export class CreateTenantDto extends createZodDto(CreateTenantRequestSchema) {}
/** Path of GET /v1/tenants/{id}. */
export class TenantIdParamsDto extends createZodDto(TenantIdParamsSchema) {}
/** Query of GET /v1/tenants. */
export class ListTenantsQueryDto extends createZodDto(ListTenantsQuerySchema) {}

/** The largest POST /v1/tenants body: a few short fields (API-4). */
const CREATE_BODY_LIMIT_BYTES = 4 * 1024;

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function personOf(principal: Principal | undefined): string {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal.personId;
}

function scopeOf(authorization: RequestAuthorization | undefined): readonly string[] {
  if (authorization?.access === undefined) throw new GuardResultMissingError('no caller context');
  return authorization.access.tenantIds;
}

@Controller('tenants')
export class TenantsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(API_HQ_DATABASE) private readonly hq: DatabaseClients,
    @Inject(TENANCY_CLOCK) private readonly now: () => Date,
    @Inject(FORGET_CALLER_CONTEXT) private readonly forgetCallerContext: ForgetCallerContext,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(CREATE_BODY_LIMIT_BYTES)
  @RequirePermission('core.tenant.create', HQ_TENANT_OBJECT)
  @ApiRoute({
    summary: 'Create a region or country tenant under HQ or a region',
    status: 201,
    response: TenantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Body() body: CreateTenantDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Tenant>> {
    const globalScope = authorization?.globalScope;
    if (globalScope === undefined || idempotency === undefined) {
      throw new GuardResultMissingError('no global scope or idempotency request');
    }
    const created = await createTenant(this.hq.writer, {
      personId: personOf(principal),
      globalScope,
      idempotency,
      body,
      now: this.now,
    });
    // After the commit: the new tenant joins the creator's scope on their
    // next request; OpenFGA follows through the outbox within seconds.
    if (principal?.kind === 'person') await this.forgetCallerContext(principal);
    return idempotentResponse(created.outcome, created.tenant);
  }

  @Get(':id')
  @RequirePermission('core.tenant.read', { type: 'tenant', from: 'param', name: 'id' })
  @ApiRoute({
    summary: 'Read a tenant in the subtree of the caller',
    status: 200,
    response: TenantSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: TenantIdParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Tenant> {
    return readTenant(
      this.api.reader,
      { personId: personOf(principal), tenantIds: scopeOf(authorization) },
      params.id,
    );
  }

  @Get()
  @RequirePermission('core.tenant.read', { type: 'tenant', from: 'query', name: 'parentId' })
  @ApiRoute({
    summary: 'List the child tenants of a tenant in the subtree of the caller (keyset pages)',
    status: 200,
    response: TenantPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListTenantsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<TenantPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listChildTenants(
      this.api.reader,
      { personId: personOf(principal), tenantIds: scopeOf(authorization) },
      {
        parentId: query.parentId,
        limit: query.limit,
        ...(afterId === undefined ? {} : { afterId }),
      },
    );
    return pageOf(rows, query.limit);
  }
}
