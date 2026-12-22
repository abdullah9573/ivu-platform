import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  BillingTenantParamsSchema,
  RejectRequestSchema,
  RequestStudentAwardRequestSchema,
  StudentAwardParamsSchema,
  StudentAwardSchema,
  type StudentAward,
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
  RequireStepUp,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  decideStudentAward,
  readStudentAward,
  requestStudentAward,
} from '../application/student-awards.js';

// Student award routes of one book (Milestone 1 task 18; CMS-FIN-01;
// SEC-02, TEN-01; threat model API-1, API-2). One person requests a
// scholarship, waiver or discount; a second person approves it after a
// fresh step-up sign-in (the database refuses the requester, D16).
// State changes need an Idempotency-Key. Award data is not cached.

/** Path of the book's routes. */
export class AwardTenantParamsDto extends createZodDto(BillingTenantParamsSchema) {}
/** Path of the routes on one award. */
export class StudentAwardParamsDto extends createZodDto(StudentAwardParamsSchema) {}
/** Body of POST .../student-awards. */
export class RequestStudentAwardDto extends createZodDto(RequestStudentAwardRequestSchema) {}
/** Body of POST .../student-awards/{awardId}/reject. */
export class RejectStudentAwardDto extends createZodDto(RejectRequestSchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 4 * 1024;

@Controller('tenants/:tenantId/student-awards')
export class AwardsController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.award.request', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request a scholarship, waiver or discount for a student on an approved fee version',
    status: 201,
    response: StudentAwardSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async request(
    @Param() params: AwardTenantParamsDto,
    @Body() body: RequestStudentAwardDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentAward>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await requestStudentAward(this.api.writer, request, body);
    return idempotentResponse(created.outcome, created.award);
  }

  @Get(':awardId')
  // Per-student relief is billing data: the invoice readers' permission.
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one student award of the book',
    status: 200,
    response: StudentAwardSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: StudentAwardParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StudentAward> {
    return readStudentAward(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.awardId,
    );
  }

  @Post(':awardId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.award.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve a requested award (fresh step-up sign-in; never its requester)',
    status: 200,
    response: StudentAwardSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: StudentAwardParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentAward>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideStudentAward(this.api.writer, request, params.awardId, 'approved');
    return idempotentResponse(decided.outcome, decided.award);
  }

  @Post(':awardId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.award.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a requested award with a reason code (fresh step-up; never its requester)',
    status: 200,
    response: StudentAwardSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async reject(
    @Param() params: StudentAwardParamsDto,
    @Body() body: RejectStudentAwardDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StudentAward>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideStudentAward(
      this.api.writer,
      request,
      params.awardId,
      'rejected',
      body.reasonCode,
    );
    return idempotentResponse(decided.outcome, decided.award);
  }
}
