import { Body, Controller, Header, Inject, Param, Post } from '@nestjs/common';
import {
  OffboardingRequestBodySchema,
  OffboardingRequestSchema,
  SignOutSchema,
  StaffPersonParamsSchema,
  type OffboardingRequest,
  type SignOut,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { writeRequest } from '../../staff-admin/application/staff-access.js';
import { requestPersonOffboarding, signPersonOut } from '../application/staff-offboarding.js';

// Offboarding and sign-out of a person who works for the tenant in the path
// (Milestone 1 task 3; OPS-05; threat model IDN-4, TOP-5). The route checks
// `core.person.offboard` or `core.session.revoke` on that tenant (404
// outside the caller's subtree); the database checks the permission on
// every tenant the person works for and refuses a person holding a role the
// caller may not remove (target protection). Both take an Idempotency-Key.

/** Path of the person routes. */
export class StaffPersonParamsDto extends createZodDto(StaffPersonParamsSchema) {}
/** Body of POST .../offboarding. */
export class OffboardingRequestDto extends createZodDto(OffboardingRequestBodySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 1024;

@Controller('tenants/:tenantId/persons/:personId')
export class StaffOffboardingController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post('offboarding')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.person.offboard', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Ask for the offboarding of a person: memberships end, accounts lock, sessions end (OPS-05)',
    status: 201,
    response: OffboardingRequestSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async offboard(
    @Param() params: StaffPersonParamsDto,
    @Body() body: OffboardingRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OffboardingRequest>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const created = await requestPersonOffboarding(
      this.api.writer,
      request,
      params.personId,
      body.reasonCode,
    );
    return idempotentResponse(created.outcome, created.request);
  }

  @Post('sign-out')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.session.revoke', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Sign a person out everywhere: older tokens are refused at once (IDN-4)',
    status: 200,
    response: SignOutSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async signOut(
    @Param() params: StaffPersonParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SignOut>> {
    const request = writeRequest(principal, authorization, params.tenantId, idempotency);
    const signedOut = await signPersonOut(this.api.writer, request, params.personId);
    return idempotentResponse(signedOut.outcome, signedOut.signOut);
  }
}
