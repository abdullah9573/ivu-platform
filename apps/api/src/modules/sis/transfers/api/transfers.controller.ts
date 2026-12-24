import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  ApproveTransferRequestSchema,
  CommentOnTransferRequestSchema,
  DeclineTransferRequestSchema,
  RejectTransferRequestSchema,
  RequestTransferRequestSchema,
  StudentTransferListSchema,
  StudentTransfersParamsSchema,
  TenantTransferListSchema,
  TenantTransferParamsSchema,
  TenantTransferSchema,
  TenantTransfersParamsSchema,
  TransferParamsSchema,
  TransferSchema,
  type StudentTransferList,
  type TenantTransfer,
  type TenantTransferList,
  type Transfer,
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
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  GuardResultMissingError,
  structureCaller,
  structureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import {
  acceptTransfer,
  approveTransfer,
  commentOnTransfer,
  declineTransfer,
  readOwnTransfers,
  readStudentTransfers,
  readTenantTransfers,
  rejectTransfer,
  requestTransfer,
  type TransferChange,
} from '../application/transfers.js';

// Student transfer routes (Milestone 1 task 30; OPS-06; owner decision
// 2026-12-19). HQ's routes check `sis.record.manage` on the fixed HQ
// object, never on an id from the request; the decisions (approval and
// rejection) need a fresh step-up. The franchise's routes check
// `sis.transfer.accept` on the path's tenant (granted to franchise_admin,
// pending the owner's approval of the role catalog change) and the
// definers check the code again and that the transfer is that tenant's
// to answer (receiving) or to comment on (sending). Every state change
// needs an Idempotency-Key. The student reads their own transfers.

/** Body of a request. */
export class RequestTransferDto extends createZodDto(RequestTransferRequestSchema) {}
/** Path of one transfer. */
export class TransferParamsDto extends createZodDto(TransferParamsSchema) {}
/** Path of a student's transfers. */
export class StudentTransfersParamsDto extends createZodDto(StudentTransfersParamsSchema) {}
/** Path of a franchise's transfers. */
export class TenantTransfersParamsDto extends createZodDto(TenantTransfersParamsSchema) {}
/** Path of one transfer on a franchise tenant. */
export class TenantTransferParamsDto extends createZodDto(TenantTransferParamsSchema) {}
/** Body of HQ's approval. */
export class ApproveTransferDto extends createZodDto(ApproveTransferRequestSchema) {}
/** Body of a decline. */
export class DeclineTransferDto extends createZodDto(DeclineTransferRequestSchema) {}
/** Body of the sending franchise's comment. */
export class CommentOnTransferDto extends createZodDto(CommentOnTransferRequestSchema) {}
/** Body of HQ's rejection. */
export class RejectTransferDto extends createZodDto(RejectTransferRequestSchema) {}

/** A few ids and codes (API-4). */
const SMALL_BODY = 2 * 1024;
const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;
const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

function answer<T>(change: TransferChange<T>): IdempotentResponse<T> {
  return idempotentResponse(change.outcome, change.value);
}

/** HQ's transfer routes: the request and the final decision. */
@Controller('transfers')
export class TransfersController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request a transfer of a program enrollment to another franchise (HQ registrar)',
    status: 201,
    response: TransferSchema,
    errors: WRITE_ERRORS,
  })
  async request(
    @Body() body: RequestTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Transfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(await requestTransfer(this.api.writer, request, body));
  }

  @Post(':transferId/approval')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve an accepted transfer, effective now or later (a second HQ registrar, step-up)',
    status: 200,
    response: TransferSchema,
    errors: WRITE_ERRORS,
  })
  async approve(
    @Param() params: TransferParamsDto,
    @Body() body: ApproveTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Transfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await approveTransfer(this.api.writer, request, params.transferId, body.effectiveAt),
    );
  }

  @Post(':transferId/rejection')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a live transfer with a reason code (HQ registrar, step-up)',
    status: 200,
    response: TransferSchema,
    errors: WRITE_ERRORS,
  })
  async reject(
    @Param() params: TransferParamsDto,
    @Body() body: RejectTransferDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Transfer>> {
    const request = structureWriteRequest(principal, authorization, idempotency);
    return answer(
      await rejectTransfer(this.api.writer, request, params.transferId, body.reasonCode),
    );
  }
}

/** A student's transfers: the student's own read and the registrar's. */
@Controller('students')
export class StudentTransfersController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('me/transfers')
  @SelfPermission('sis.record.read_own')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The signed-in student's own transfers",
    status: 200,
    response: StudentTransferListSchema,
    errors: [403],
  })
  async own(@CurrentPrincipal() principal: Principal | undefined): Promise<StudentTransferList> {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    return readOwnTransfers(this.api.reader, principal.personId);
  }

  @Get(':studentId/transfers')
  @RequirePermission('sis.record.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "A student's transfers (HQ registrar)",
    status: 200,
    response: StudentTransferListSchema,
    errors: [403, 503],
  })
  async list(
    @Param() params: StudentTransfersParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StudentTransferList> {
    return readStudentTransfers(
      this.api.reader,
      { caller: structureCaller(principal, authorization) },
      params.studentId,
    );
  }
}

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
