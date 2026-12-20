import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ListRoleGrantsQuerySchema,
  RequestRoleGrantRequestSchema,
  RevokeRoleGrantRequestSchema,
  RoleGrantPageSchema,
  RoleGrantParamsSchema,
  RoleGrantSchema,
  StaffTenantParamsSchema,
  type RoleGrant,
  type RoleGrantPage,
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
  RequireStepUp,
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
import { staffCaller, writeRequest } from '../../staff-admin/application/staff-access.js';
import {
  decideTenantRoleGrant,
  listTenantRoleGrants,
  readTenantRoleGrant,
  requestTenantRoleGrant,
} from '../application/staff-role-grants.js';

// Role grants of one tenant (Milestone 1 task 3; D16; FMS-09, TEN-05,
// SEC-02; threat model TOP-6, IDN-10). Every route checks
// `core.role_grant.manage` on the tenant in the path (404 outside the
// caller's subtree); the database decides grantability, approver rules,
// conflicts and removability. Approval needs a fresh step-up sign-in with a
// second factor (@RequireStepUp: an older sign-in is refused before any
// database work). State-changing routes need an Idempotency-Key.

/** Path of the tenant routes. */
export class RoleGrantTenantParamsDto extends createZodDto(StaffTenantParamsSchema) {}
/** Path of the routes on one grant. */
export class RoleGrantParamsDto extends createZodDto(RoleGrantParamsSchema) {}
/** Body of POST .../role-grants. */
export class RequestRoleGrantDto extends createZodDto(RequestRoleGrantRequestSchema) {}
/** Body of POST .../role-grants/{grantId}/revoke. */
export class RevokeRoleGrantDto extends createZodDto(RevokeRoleGrantRequestSchema) {}
/** Query of GET .../role-grants. */
export class ListRoleGrantsQueryDto extends createZodDto(ListRoleGrantsQuerySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields; purpose and reason are at most 500 characters each (API-4). */
const BODY_BYTES = 4 * 1024;

@Controller('tenants/:tenantId/role-grants')
export class StaffRoleGrantsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post()
  @Idempotent()
  @BodyLimit(BODY_BYTES)
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request a role grant on a membership of the tenant (a role the caller may grant)',
    status: 201,
    response: RoleGrantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async request(
    @Param() params: RoleGrantTenantParamsDto,
    @Body() body: RequestRoleGrantDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoleGrant>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const created = await requestTenantRoleGrant(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.grant);
  }

  @Post(':grantId/approve')
  @Idempotent()
  @BodyLimit(BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a requested grant (fresh step-up sign-in; never the grantee or, where two are needed, the requester)',
    status: 200,
    response: RoleGrantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: RoleGrantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoleGrant>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideTenantRoleGrant(this.api.writer, request, params.grantId, {
      action: 'approve',
    });
    return idempotentResponse(decided.outcome, decided.grant);
  }

  @Post(':grantId/reject')
  @Idempotent()
  @BodyLimit(BODY_BYTES)
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a requested grant, or withdraw one the caller requested',
    status: 200,
    response: RoleGrantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reject(
    @Param() params: RoleGrantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoleGrant>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideTenantRoleGrant(this.api.writer, request, params.grantId, {
      action: 'reject',
    });
    return idempotentResponse(decided.outcome, decided.grant);
  }

  @Post(':grantId/revoke')
  @Idempotent()
  @BodyLimit(BODY_BYTES)
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Revoke an approved grant (a role the caller may grant or remove)',
    status: 200,
    response: RoleGrantSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async revoke(
    @Param() params: RoleGrantParamsDto,
    @Body() body: RevokeRoleGrantDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoleGrant>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideTenantRoleGrant(this.api.writer, request, params.grantId, {
      action: 'revoke',
      reasonCode: body.reasonCode,
    });
    return idempotentResponse(decided.outcome, decided.grant);
  }

  @Get()
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the role grants of the tenant (keyset pages)',
    status: 200,
    response: RoleGrantPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: RoleGrantTenantParamsDto,
    @Query() query: ListRoleGrantsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RoleGrantPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listTenantRoleGrants(
      this.api.reader,
      staffCaller(principal, authorization),
      params.tenantId,
      { ...query, ...(afterId === undefined ? {} : { afterId }) },
    );
    return pageOf(rows, query.limit);
  }

  @Get(':grantId')
  @RequirePermission('core.role_grant.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one role grant of the tenant',
    status: 200,
    response: RoleGrantSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: RoleGrantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RoleGrant> {
    return readTenantRoleGrant(
      this.api.reader,
      staffCaller(principal, authorization),
      params.tenantId,
      params.grantId,
    );
  }
}
