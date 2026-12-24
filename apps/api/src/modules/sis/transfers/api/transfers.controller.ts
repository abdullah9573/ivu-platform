import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  ApproveTransferRequestSchema,
  RejectTransferRequestSchema,
  RequestTransferRequestSchema,
  StudentTransferListSchema,
  StudentTransfersParamsSchema,
  TransferParamsSchema,
  TransferSchema,
  type StudentTransferList,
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
import { approveTransfer } from '../application/approve-transfer.js';
import { readOwnTransfers, readStudentTransfers } from '../application/read-transfers.js';
import { rejectTransfer } from '../application/reject-transfer.js';
import { requestTransfer } from '../application/request-transfer.js';
import { SMALL_BODY, WRITE_ERRORS, answer } from './transfer-routes.js';

// HQ's student transfer routes (Milestone 1 task 30; OPS-06; owner decision
// 2026-12-19): `sis.record.manage` on the fixed HQ object, never on an id
// from the request; the decisions (approval and rejection) need a fresh
// step-up; every step needs an Idempotency-Key. The definers check the
// code again. The student reads their own transfers.

/** Body of a request. */
export class RequestTransferDto extends createZodDto(RequestTransferRequestSchema) {}
/** Path of one transfer. */
export class TransferParamsDto extends createZodDto(TransferParamsSchema) {}
/** Path of a student's transfers. */
export class StudentTransfersParamsDto extends createZodDto(StudentTransfersParamsSchema) {}
/** Body of HQ's approval. */
export class ApproveTransferDto extends createZodDto(ApproveTransferRequestSchema) {}
/** Body of HQ's rejection. */
export class RejectTransferDto extends createZodDto(RejectTransferRequestSchema) {}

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
