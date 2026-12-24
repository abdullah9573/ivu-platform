import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  CommentOnTransferRequestSchema,
  DeclineTransferRequestSchema,
  TenantTransferListSchema,
  TenantTransferParamsSchema,
  TenantTransferSchema,
  TenantTransfersParamsSchema,
  type TenantTransfer,
  type TenantTransferList,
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
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  structureCaller,
  structureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { acceptTransfer, declineTransfer } from '../application/answer-transfer.js';
import { commentOnTransfer } from '../application/comment-on-transfer.js';
import { readTenantTransfers } from '../application/read-transfers.js';
import { SMALL_BODY, WRITE_ERRORS, answer } from './transfer-routes.js';

// The franchise's student transfer routes (Milestone 1 task 30; owner
// decision 2026-12-19): `sis.transfer.accept` on the path's tenant
// (granted to franchise_admin, pending the owner's approval of the role
// catalog change); the definers check the code again and that the transfer
// is that tenant's to answer (receiving) or to comment on (sending). Every
// step needs an Idempotency-Key.

/** Path of a franchise's transfers. */
export class TenantTransfersParamsDto extends createZodDto(TenantTransfersParamsSchema) {}
/** Path of one transfer on a franchise tenant. */
export class TenantTransferParamsDto extends createZodDto(TenantTransferParamsSchema) {}
/** Body of a decline. */
export class DeclineTransferDto extends createZodDto(DeclineTransferRequestSchema) {}
/** Body of the sending franchise's comment. */
export class CommentOnTransferDto extends createZodDto(CommentOnTransferRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

/** The franchise's side: accept or decline incoming, comment on outgoing. */
@Controller('tenants/:tenantId/transfers')
export class TenantTransfersController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('sis.transfer.accept', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "A franchise's incoming and outgoing transfers (franchise admin)",
    status: 200,
    response: TenantTransferListSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: TenantTransfersParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<TenantTransferList> {
    return readTenantTransfers(
      this.api.reader,
      { caller: structureCaller(principal, authorization) },
      params.tenantId,
    );
  }

  @Post(':transferId/acceptance')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.transfer.accept', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Accept an incoming transfer (receiving franchise admin)',
    status: 200,
    response: TenantTransferSchema,
    errors: WRITE_ERRORS,
  })
  async accept(
    @Param() params: TenantTransferParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantTransfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await acceptTransfer(this.api.writer, request, params.tenantId, params.transferId),
    );
  }

  @Post(':transferId/decline')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.transfer.accept', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Decline an incoming transfer with a reason code (receiving franchise admin)',
    status: 200,
    response: TenantTransferSchema,
    errors: WRITE_ERRORS,
  })
  async decline(
    @Param() params: TenantTransferParamsDto,
    @Body() body: DeclineTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantTransfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await declineTransfer(
        this.api.writer,
        request,
        params.tenantId,
        params.transferId,
        body.reasonCode,
      ),
    );
  }

  @Post(':transferId/comment')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.transfer.accept', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Comment once on an outgoing transfer before the deadline (sending franchise admin)',
    status: 200,
    response: TenantTransferSchema,
    errors: WRITE_ERRORS,
  })
  async comment(
    @Param() params: TenantTransferParamsDto,
    @Body() body: CommentOnTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TenantTransfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await commentOnTransfer(
        this.api.writer,
        request,
        params.tenantId,
        params.transferId,
        body.commentCode,
      ),
    );
  }
}
