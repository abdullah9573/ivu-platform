import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  ListPrivilegedRemovalsQuerySchema,
  PrivilegedRemovalPageSchema,
  PrivilegedRemovalParamsSchema,
  PrivilegedRemovalSchema,
  RequestPrivilegedRemovalRequestSchema,
  type PrivilegedRemoval,
  type PrivilegedRemovalPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_ID,
  HQ_TENANT_OBJECT,
  Idempotent,
  RequirePermission,
  RequireStepUp,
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
  decidePrivilegedRemoval,
  listPrivilegedRemovals,
  readPrivilegedRemoval,
  requestPrivilegedRemoval,
} from '../application/privileged-removals.js';

// Two-person removal of HQ privileged holders (Milestone 1 task 4; decision
// log 2026-12-19, owner decision "removing HQ privileged holders"; OPS-05,
// SEC-02; threat model IDN-4, IDN-10, TOP-5, TOP-6). The routes act on the
// HQ tenant only: the policy guard checks the permission on the fixed HQ
// object (HQ_TENANT_OBJECT, never an id from the request), and the database
// checks everything again. Asking needs `core.person.offboard` and a fresh
// second-factor sign-in; deciding needs `core.privileged_removal.approve`
// (privacy_officer and security_auditor) and a fresh sign-in with a
// security key or passkey (@RequireStepUp({ phishingResistant: true }))
// before any database work; reading needs `core.privileged_removal.read`.
// State-changing routes need an Idempotency-Key.

/** Path of the routes on one removal request. */
export class PrivilegedRemovalParamsDto extends createZodDto(PrivilegedRemovalParamsSchema) {}
/** Body of POST /v1/privileged-removals. */
export class RequestPrivilegedRemovalDto extends createZodDto(
  RequestPrivilegedRemovalRequestSchema,
) {}
/** Query of GET /v1/privileged-removals. */
export class ListPrivilegedRemovalsQueryDto extends createZodDto(
  ListPrivilegedRemovalsQuerySchema,
) {}

const SMALL_BODY_BYTES = 1024;

@Controller('privileged-removals')
export class PrivilegedRemovalsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  // A fresh second-factor sign-in: asking signs a privileged holder out at
  // once (PR #41 review S1).
  @RequireStepUp()
  @RequirePermission('core.person.offboard', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Ask for the removal of an HQ privileged holder: they are signed out at once and every security auditor is told',
    status: 201,
    response: PrivilegedRemovalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async request(
    @Body() body: RequestPrivilegedRemovalDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivilegedRemoval>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const created = await requestPrivilegedRemoval(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.removal);
  }

  @Post(':requestId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.privileged_removal.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a removal (fresh security-key sign-in; never the requester or the target): grants revoked, accounts locked, memberships ended',
    status: 200,
    response: PrivilegedRemovalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: PrivilegedRemovalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivilegedRemoval>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decidePrivilegedRemoval(
      this.api.writer,
      request,
      params.requestId,
      'approve',
    );
    return idempotentResponse(decided.outcome, decided.removal);
  }

  @Post(':requestId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  // The same assurance as approval: a refusal keeps a suspected attacker's
  // grants (PR #41 review S2).
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.privileged_removal.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Refuse a removal request (the people who may approve it)',
    status: 200,
    response: PrivilegedRemovalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reject(
    @Param() params: PrivilegedRemovalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivilegedRemoval>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decidePrivilegedRemoval(
      this.api.writer,
      request,
      params.requestId,
      'reject',
    );
    return idempotentResponse(decided.outcome, decided.removal);
  }

  @Post(':requestId/confirm-suspension')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  // A second approver freezes a suspected approver (review round 2).
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('core.privileged_removal.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Confirm the suspension of a suspected takeover of an approver (a second approver; fresh security-key sign-in)',
    status: 200,
    response: PrivilegedRemovalSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async confirmSuspension(
    @Param() params: PrivilegedRemovalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivilegedRemoval>> {
    const request = writeRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decidePrivilegedRemoval(
      this.api.writer,
      request,
      params.requestId,
      'confirm-suspension',
    );
    return idempotentResponse(decided.outcome, decided.removal);
  }

  @Get()
  @RequirePermission('core.privileged_removal.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'List removal requests of HQ privileged holders: all for approvers, their own for requesters (keyset pages)',
    status: 200,
    response: PrivilegedRemovalPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListPrivilegedRemovalsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PrivilegedRemovalPage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listPrivilegedRemovals(
      this.api.reader,
      staffCaller(principal, authorization),
      { limit: query.limit, ...(afterId === undefined ? {} : { afterId }) },
    );
    return pageOf(rows, query.limit);
  }

  @Get(':requestId')
  @RequirePermission('core.privileged_removal.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one removal request of an HQ privileged holder',
    status: 200,
    response: PrivilegedRemovalSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: PrivilegedRemovalParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PrivilegedRemoval> {
    return readPrivilegedRemoval(
      this.api.reader,
      staffCaller(principal, authorization),
      params.requestId,
    );
  }
}
