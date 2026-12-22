import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  LegalHoldPageSchema,
  LegalHoldParamsSchema,
  LegalHoldSchema,
  ListLegalHoldsQuerySchema,
  PlaceLegalHoldRequestSchema,
  RequestLegalHoldReleaseRequestSchema,
  type LegalHold,
  type LegalHoldPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  Idempotent,
  RequirePermission,
  RequireStepUp,
  decodeIdCursor,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { idempotencyOf, privacyCaller } from '../../shared/privacy-access.js';
import {
  cancelLegalHoldRelease,
  listLegalHolds,
  placeLegalHold,
  readLegalHold,
  releaseLegalHold,
  requestLegalHoldRelease,
  type HoldOutcome,
} from '../application/legal-holds.js';

// Legal holds (Milestone 1 task 46; SRS SEC-08). Every route checks
// `privacy.legal_hold.manage` (privacy_officer, its only holder) on the
// fixed HQ object; the database checks the permission and the two-person
// release again. Placing and releasing need a fresh second-factor sign-in,
// the release a security key or passkey (it lets erasure and purges reach
// the data again). State-changing routes need an Idempotency-Key.

/** Path of the routes on one hold. */
export class LegalHoldParamsDto extends createZodDto(LegalHoldParamsSchema) {}
/** Body of POST /v1/legal-holds. */
export class PlaceLegalHoldDto extends createZodDto(PlaceLegalHoldRequestSchema) {}
/** Body of POST .../release-request. */
export class RequestLegalHoldReleaseDto extends createZodDto(
  RequestLegalHoldReleaseRequestSchema,
) {}
/** Query of GET /v1/legal-holds. */
export class ListLegalHoldsQueryDto extends createZodDto(ListLegalHoldsQuerySchema) {}

const SMALL_BODY_BYTES = 1024;
const EMPTY_BODY_BYTES = 256;
const RESPONSE = {
  status: 200,
  response: LegalHoldSchema,
  errors: [403, 404, 409, 422, 503],
} as const;

@Controller('legal-holds')
export class LegalHoldsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  private static answer(result: HoldOutcome): IdempotentResponse<LegalHold> {
    return idempotentResponse(result.outcome, result.hold);
  }

  @Get()
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Legal holds, newest first, optionally by status',
    status: 200,
    response: LegalHoldPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListLegalHoldsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LegalHoldPage> {
    return listLegalHolds(this.api.reader, privacyCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
  }

  @Get(':holdId')
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One legal hold',
    status: 200,
    response: LegalHoldSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: LegalHoldParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LegalHold> {
    return readLegalHold(this.api.reader, privacyCaller(principal, authorization), params.holdId);
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    status: 201,
    summary: 'Place a legal hold on a person or a tenant: erasure and retention purges stop',
  })
  async place(
    @Body() body: PlaceLegalHoldDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LegalHold>> {
    return LegalHoldsController.answer(
      await placeLegalHold(this.api.writer, {
        caller: privacyCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
        body,
      }),
    );
  }

  @Post(':holdId/release-request')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary: 'Ask for the release of a hold; a different privacy officer must release it',
  })
  async requestRelease(
    @Param() params: LegalHoldParamsDto,
    @Body() body: RequestLegalHoldReleaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LegalHold>> {
    return LegalHoldsController.answer(
      await requestLegalHoldRelease(this.api.writer, {
        caller: privacyCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
        holdId: params.holdId,
        body,
      }),
    );
  }

  @Post(':holdId/release-request/cancel')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...RESPONSE, summary: 'Withdraw or refuse a release request: the hold stays' })
  async cancelRelease(
    @Param() params: LegalHoldParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LegalHold>> {
    return LegalHoldsController.answer(
      await cancelLegalHoldRelease(this.api.writer, {
        caller: privacyCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
        holdId: params.holdId,
      }),
    );
  }

  @Post(':holdId/release')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('privacy.legal_hold.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'Release a hold as the second privacy officer (never the one who asked, never the held person)',
  })
  async release(
    @Param() params: LegalHoldParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<LegalHold>> {
    return LegalHoldsController.answer(
      await releaseLegalHold(this.api.writer, {
        caller: privacyCaller(principal, authorization),
        idempotency: idempotencyOf(idempotency),
        holdId: params.holdId,
      }),
    );
  }
}
