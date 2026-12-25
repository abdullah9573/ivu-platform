import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreateInvitationRequestSchema,
  CreateStaffRequestSchema,
  CreatedInvitationSchema,
  EndMembershipRequestSchema,
  InvitationParamsSchema,
  InvitationSchema,
  ListMembershipsQuerySchema,
  MembershipPageSchema,
  MembershipParamsSchema,
  MembershipSchema,
  SetupLinkRequestSchema,
  StaffTenantParamsSchema,
  type CreatedInvitation,
  type Invitation,
  type Membership,
  type MembershipPage,
  type SetupLinkRequest,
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
  PERSONAL_DATA_KEY_STORE,
  RequirePermission,
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { createStaff } from '../../persons/application/staff-persons.js';
import { staffCaller, writeRequest } from '../../staff-admin/application/staff-access.js';
import {
  createInvitation,
  endTenantMembership,
  listMemberships,
  readMembership,
  requestSetupLink,
  revokeTenantInvitation,
} from '../application/staff-memberships.js';

// Invitations, staff persons and memberships of one tenant (Milestone 1
// task 3; SEC-02, TEN-01, OPS-05; threat model API-1, API-2, API-4, IDN-12).
// Every route checks `core.membership.manage` on the tenant in the path
// (OpenFGA through the policy guard: a tenant outside the caller's subtree
// answers 404), and the database functions check it again with target
// protection. State-changing routes need an Idempotency-Key (SRS §19, D13).
// Nothing here is cached: the answers are per caller and change with grants.

/** Path of the tenant routes. */
export class StaffTenantParamsDto extends createZodDto(StaffTenantParamsSchema) {}
/** Path of the invitation routes. */
export class InvitationParamsDto extends createZodDto(InvitationParamsSchema) {}
/** Path of the membership routes. */
export class MembershipParamsDto extends createZodDto(MembershipParamsSchema) {}
/** Body of POST .../invitations. */
export class CreateInvitationDto extends createZodDto(CreateInvitationRequestSchema) {}
/** Body of POST .../staff. */
export class CreateStaffDto extends createZodDto(CreateStaffRequestSchema) {}
/** Body of POST .../memberships/{membershipId}/end. */
export class EndMembershipDto extends createZodDto(EndMembershipRequestSchema) {}
/** Query of GET .../memberships. */
export class ListMembershipsQueryDto extends createZodDto(ListMembershipsQuerySchema) {}

/** The tenant object of these routes: the path's tenant id (OpenFGA decides). */
const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY_BYTES = 4 * 1024;

@Controller('tenants/:tenantId')
export class StaffMembershipsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Post('invitations')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  // No token in the answer since Milestone 2 task 3 (it is only in the
  // invitation email); the headers stay as defence in depth (IDN-12).
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiRoute({
    summary: 'Invite a person to the tenant (the invitation is emailed with its one-time code)',
    status: 201,
    response: CreatedInvitationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async invite(
    @Param() params: StaffTenantParamsDto,
    @Body() body: CreateInvitationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreatedInvitation>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const created = await createInvitation(this.api.writer, this.keyStore, request, body);
    return idempotentResponse(created.outcome, created.invitation);
  }

  @Post('invitations/:invitationId/revoke')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Revoke a pending invitation of the tenant',
    status: 200,
    response: InvitationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async revokeInvitation(
    @Param() params: InvitationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Invitation>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const revoked = await revokeTenantInvitation(this.api.writer, request, params.invitationId);
    return idempotentResponse(revoked.outcome, revoked.invitation);
  }

  @Post('staff')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Create a new staff person with their membership; the worker provisions their sign-in account',
    status: 201,
    response: MembershipSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createStaff(
    @Param() params: StaffTenantParamsDto,
    @Body() body: CreateStaffDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Membership>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const created = await createStaff(this.api.writer, this.keyStore, request, body);
    return idempotentResponse(created.outcome, created.membership);
  }

  @Get('memberships')
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'List the memberships of the tenant (keyset pages; names only for its own staff administrators, never emails)',
    status: 200,
    response: MembershipPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: StaffTenantParamsDto,
    @Query() query: ListMembershipsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<MembershipPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listMemberships(
      this.api.reader,
      this.keyStore,
      staffCaller(principal, authorization),
      params.tenantId,
      { ...query, ...(afterId === undefined ? {} : { afterId }) },
    );
    return pageOf(rows, query.limit);
  }

  @Get('memberships/:membershipId')
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one membership of the tenant',
    status: 200,
    response: MembershipSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: MembershipParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Membership> {
    return readMembership(
      this.api.reader,
      this.keyStore,
      staffCaller(principal, authorization),
      params.tenantId,
      params.membershipId,
    );
  }

  @Post('memberships/:membershipId/end')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'End a membership of the tenant now (not one holding a role the caller may not remove)',
    status: 200,
    response: MembershipSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async end(
    @Param() params: MembershipParamsDto,
    @Body() body: EndMembershipDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Membership>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const ended = await endTenantMembership(
      this.api.writer,
      request,
      params.membershipId,
      body.reasonCode,
    );
    return idempotentResponse(ended.outcome, ended.membership);
  }

  @Post('memberships/:membershipId/setup-link')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Send the account setup link again (administrator-created staff whose sign-in is not set up yet)',
    status: 200,
    response: SetupLinkRequestSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async setupLink(
    @Param() params: MembershipParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SetupLinkRequest>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestSetupLink(this.api.writer, request, params.membershipId);
    return idempotentResponse(requested.outcome, requested.setupLink);
  }
}
