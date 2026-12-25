import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreatePrivacyRequestRequestSchema,
  ErasureTaskParamsSchema,
  ExtendPrivacyRequestRequestSchema,
  InvitationCandidateListSchema,
  InvitationCandidateParamsSchema,
  ResolveInvitationCandidateRequestSchema,
  type InvitationCandidateList,
  ListPrivacyRequestsQuerySchema,
  PrivacyRequestPageSchema,
  PrivacyRequestParamsSchema,
  PrivacyRequestSchema,
  RejectPrivacyRequestRequestSchema,
  VerifyIdentityRequestSchema,
  type PrivacyRequest,
  type PrivacyRequestPage,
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
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { idempotencyOf, privacyCaller } from '../../shared/privacy-access.js';
import {
  approveRequestErasure,
  closeHeldErasure,
  confirmErasureTask,
  planRequestErasure,
  resumeErasure,
} from '../application/erasure.js';
import {
  approveExport,
  prepareExport,
  readExportReview,
  reopenExport,
} from '../application/exports.js';
import {
  acceptIntake,
  completeRectification,
  createRequestForSubject,
  extendRequest,
  listPrivacyRequests,
  readPrivacyRequest,
  rejectRequest,
  verifyIdentity,
  type RequestOutcome,
} from '../application/requests.js';
import {
  listInvitationCandidates,
  resolveInvitationCandidate,
} from '../application/invitation-candidates.js';
import { PRIVACY_KEY_STORE } from './privacy-tokens.js';

// The privacy officer's request routes (Milestone 1 task 46; SRS SEC-08,
// TEN-06; owner decisions on task 65: only `privacy_officer` decides
// requests; a data export needs a second approver holding
// `core.data_export.approve`). Every route checks its permission on the
// fixed HQ object (HQ answers every request); the database checks every
// step and every four-eyes rule again. Approvals need a fresh second-factor
// sign-in, the erasure approval a security key or passkey (it destroys the
// person's key). State-changing routes need an Idempotency-Key; answers
// carry IDs and codes only and are never cached.

/** Path of the routes on one request. */
export class PrivacyRequestParamsDto extends createZodDto(PrivacyRequestParamsSchema) {}
/** Path of POST .../tasks/{target}/confirm. */
export class ErasureTaskParamsDto extends createZodDto(ErasureTaskParamsSchema) {}
/** Body of POST /v1/privacy-requests. */
export class CreatePrivacyRequestDto extends createZodDto(CreatePrivacyRequestRequestSchema) {}
/** Body of POST .../verify-identity. */
export class VerifyIdentityDto extends createZodDto(VerifyIdentityRequestSchema) {}
/** Body of POST .../extend. */
export class ExtendPrivacyRequestDto extends createZodDto(ExtendPrivacyRequestRequestSchema) {}
/** Body of POST .../reject. */
export class RejectPrivacyRequestDto extends createZodDto(RejectPrivacyRequestRequestSchema) {}
/** Path of the resolve route of one recorded invitation. */
export class InvitationCandidateParamsDto extends createZodDto(InvitationCandidateParamsSchema) {}
/** Body of the resolve route. */
export class ResolveInvitationCandidateDto extends createZodDto(
  ResolveInvitationCandidateRequestSchema,
) {}
/** Query of GET /v1/privacy-requests. */
export class ListPrivacyRequestsQueryDto extends createZodDto(ListPrivacyRequestsQuerySchema) {}

const SMALL_BODY_BYTES = 1024;
const EMPTY_BODY_BYTES = 256;

const RESPONSE = {
  status: 200,
  response: PrivacyRequestSchema,
  errors: [403, 404, 409, 422, 503],
} as const;

@Controller('privacy-requests')
export class PrivacyRequestsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PRIVACY_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  private write(
    principal: Principal | undefined,
    authorization: RequestAuthorization | undefined,
    idempotency: IdempotencyRequest | undefined,
  ) {
    return {
      caller: privacyCaller(principal, authorization),
      idempotency: idempotencyOf(idempotency),
    };
  }

  private static answer(result: RequestOutcome): IdempotentResponse<PrivacyRequest> {
    return idempotentResponse(result.outcome, result.request);
  }

  @Get()
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The privacy request queue, oldest first (deadline order), optionally by status',
    status: 200,
    response: PrivacyRequestPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListPrivacyRequestsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PrivacyRequestPage> {
    return listPrivacyRequests(this.api.reader, privacyCaller(principal, authorization), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
  }

  @Get(':requestId')
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One privacy request with its erasure tasks and export summary',
    status: 200,
    response: PrivacyRequestSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PrivacyRequest> {
    return readPrivacyRequest(
      this.api.reader,
      privacyCaller(principal, authorization),
      params.requestId,
    );
  }

  /**
   * The export approver reads the request to review it: the approval
   * permission, not the officer's.
   */
  @Get(':requestId/export-review')
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'An access request whose export waits for approval, with its summary (counts and redactions, no data); anything else answers 404',
    status: 200,
    response: PrivacyRequestSchema,
    errors: [403, 404, 503],
  })
  async exportReview(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PrivacyRequest> {
    return readExportReview(
      this.api.reader,
      privacyCaller(principal, authorization),
      params.requestId,
    );
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record a request received another way; a second privacy officer must accept it before work starts',
    status: 201,
    response: PrivacyRequestSchema,
    errors: [403, 409, 422, 503],
  })
  async create(
    @Body() body: CreatePrivacyRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await createRequestForSubject(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        body,
      }),
    );
  }

  @Post(':requestId/intake-approval')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'A second privacy officer accepts a request recorded for someone else (never the officer who recorded it)',
  })
  async acceptIntake(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await acceptIntake(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/verify-identity')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary: "Record how the person's identity was confirmed and start work on the request",
  })
  async verifyIdentity(
    @Param() params: PrivacyRequestParamsDto,
    @Body() body: VerifyIdentityDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await verifyIdentity(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
        body,
      }),
    );
  }

  @Post(':requestId/extend')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary: 'Extend the deadline once, at most three months after receipt in all',
  })
  async extend(
    @Param() params: PrivacyRequestParamsDto,
    @Body() body: ExtendPrivacyRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await extendRequest(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
        body,
      }),
    );
  }

  @Post(':requestId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...RESPONSE, summary: 'Refuse a request with its legal basis' })
  async reject(
    @Param() params: PrivacyRequestParamsDto,
    @Body() body: RejectPrivacyRequestDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await rejectRequest(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
        body,
      }),
    );
  }

  @Post(':requestId/complete-rectification')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary: 'Record that the correction was made by the module that holds the data',
  })
  async completeRectification(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await completeRectification(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/export')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      "Prepare the person's export (third-party and reporter data withheld with a recorded exemption); a second person approves it",
  })
  async prepareExport(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await prepareExport(this.api.writer, this.keyStore, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/export/reopen')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({ ...RESPONSE, summary: 'Send a prepared export back for a new preparation' })
  async reopenExport(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await reopenExport(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/approve-export')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('core.data_export.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'Approve the export as the second person (never its preparer, requester or subject); the person can then download it',
  })
  async approveExport(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await approveExport(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/erasure-plan')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'Plan the erasure: what is erased and what a retention rule keeps; refused under a legal hold',
  })
  async planErasure(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await planRequestErasure(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/approve-erasure')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      "Approve the erasure as a second privacy officer (never the planner, requester or subject): the identity record is erased and the person's key destroyed",
  })
  async approveErasure(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await approveRequestErasure(this.api.writer, this.keyStore, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/erasure/close-held')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp({ phishingResistant: true })
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'Close an approved erasure that a legal hold placed by another officer stopped, as refused for the hold',
  })
  async closeHeldErasure(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await closeHeldErasure(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Post(':requestId/erasure/resume')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary: 'Run the pending steps of an approved erasure again (each is safe to repeat)',
  })
  async resumeErasure(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await resumeErasure(this.api.writer, this.keyStore, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
      }),
    );
  }

  @Get(':requestId/invitation-candidates')
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Invitations the erasure could not match safely by address, to review one by one (IDs only)',
    status: 200,
    response: InvitationCandidateListSchema,
    errors: [403, 404, 503],
  })
  async invitationCandidates(
    @Param() params: PrivacyRequestParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<InvitationCandidateList> {
    return listInvitationCandidates(
      this.api.reader,
      privacyCaller(principal, authorization),
      params.requestId,
    );
  }

  @Post(':requestId/invitation-candidates/:tenantId/:invitationId/resolve')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Resolve one recorded invitation: scrubbed (it was the person's: hash replaced, a pending one revoked) or not_subject; audited",
    status: 200,
    response: InvitationCandidateListSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async resolveInvitationCandidate(
    @Param() params: InvitationCandidateParamsDto,
    @Body() body: ResolveInvitationCandidateDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<InvitationCandidateList>> {
    const resolved = await resolveInvitationCandidate(this.api.writer, {
      ...this.write(principal, authorization, idempotency),
      requestId: params.requestId,
      tenantId: params.tenantId,
      invitationId: params.invitationId,
      body,
    });
    return idempotentResponse(resolved.outcome, resolved.list);
  }

  @Post(':requestId/tasks/:target/confirm')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_BYTES)
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    ...RESPONSE,
    summary:
      'Confirm a manual erasure step done outside IVU (the identity-provider account); the request completes when none is left',
  })
  async confirmTask(
    @Param() params: ErasureTaskParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<PrivacyRequest>> {
    return PrivacyRequestsController.answer(
      await confirmErasureTask(this.api.writer, {
        ...this.write(principal, authorization, idempotency),
        requestId: params.requestId,
        target: params.target,
      }),
    );
  }
}
