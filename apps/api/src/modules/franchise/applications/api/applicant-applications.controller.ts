import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApplicationDocumentParamsSchema,
  AttachApplicationDocumentRequestSchema,
  CreateFranchiseApplicationRequestSchema,
  FranchiseApplicationPageSchema,
  FranchiseApplicationParamsSchema,
  FranchiseApplicationSchema,
  ListFranchiseApplicationsQuerySchema,
  UpdateFranchiseApplicationRequestSchema,
  type FranchiseApplication,
  type FranchiseApplicationPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  PERSONAL_DATA_KEY_STORE,
  SelfPermission,
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
} from '../../../../platform/index.js';
import {
  attachDocument,
  createApplication,
  detachDocument,
  listOwnApplications,
  readOwnApplication,
  submitApplication,
  updateOwnDraft,
  withdrawApplication,
  type ApplicantWrite,
} from '../application/applicant-applications.js';
import { FRANCHISE_APPLICANT_CLIENT_IDS } from './franchise-tokens.js';

// The applicant's routes (Milestone 1 task 19; FMS-04, FMS-05; SRS §27
// POST /v1/franchise-applications; milestone Decisions 13 and 17). Each has
// the self rule `franchise.self.apply` (any signed-in, active person; never
// another person's application, which answers 404) and is open only to the
// applicant client (Decisions 13): a staff sign-in gets 403. State-changing
// routes need an Idempotency-Key (SRS §19). Strict request DTOs from
// @ivu/contracts (API-4); the applicant, tenants and statuses never come from
// the body (API-1).

/** Body of POST /v1/franchise-applications. */
export class CreateFranchiseApplicationDto extends createZodDto(
  CreateFranchiseApplicationRequestSchema,
) {}
/** Body of PATCH /v1/me/franchise-applications/{applicationId}. */
export class UpdateFranchiseApplicationDto extends createZodDto(
  UpdateFranchiseApplicationRequestSchema,
) {}
/** Body of POST .../documents. */
export class AttachApplicationDocumentDto extends createZodDto(
  AttachApplicationDocumentRequestSchema,
) {}
/** Path of one application. */
export class FranchiseApplicationParamsDto extends createZodDto(FranchiseApplicationParamsSchema) {}
/** Path of one attached document. */
export class ApplicationDocumentParamsDto extends createZodDto(ApplicationDocumentParamsSchema) {}
/** Query of the application lists. */
export class ListFranchiseApplicationsQueryDto extends createZodDto(
  ListFranchiseApplicationsQuerySchema,
) {}

/** A draft update carries at most 20 owners with short names. */
const DRAFT_BODY_LIMIT_BYTES = 8 * 1024;
const SMALL_BODY_BYTES = 1024;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The applicant's own applications, open to the applicant client only. */
@Controller()
export class ApplicantApplicationsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(FRANCHISE_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
  ) {}

  private applicant(principal: Principal | undefined): { readonly personId: string } {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    // Applicants sign in through the applicant client (Decisions 13).
    if (!this.applicantClients.includes(principal.clientId)) {
      throw new ForbiddenException({ code: 'franchise.applicant_client_required' });
    }
    return { personId: principal.personId };
  }

  private write(
    principal: Principal | undefined,
    idempotency: IdempotencyRequest | undefined,
  ): ApplicantWrite {
    if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
    return { caller: this.applicant(principal), idempotency };
  }

  @Post('franchise-applications')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Start a franchise application (a draft the applicant completes and submits)',
    status: 201,
    response: FranchiseApplicationSchema,
    errors: [403, 409, 422, 503],
  })
  async create(
    @Body() body: CreateFranchiseApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const created = await createApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      body,
    );
    return idempotentResponse(created.outcome, created.application);
  }

  @Get('me/franchise-applications')
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Your own franchise applications, oldest first',
    status: 200,
    response: FranchiseApplicationPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListFranchiseApplicationsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<FranchiseApplicationPage> {
    const rows = await listOwnApplications(this.api.reader, this.applicant(principal), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { afterId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
    return pageOf(rows, query.limit);
  }

  @Get('me/franchise-applications/:applicationId')
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One of your own franchise applications (404 for anyone else’s)',
    status: 200,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: FranchiseApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<FranchiseApplication> {
    return readOwnApplication(
      this.api.reader,
      this.keyStore,
      this.applicant(principal),
      params.applicationId,
    );
  }

  @Patch('me/franchise-applications/:applicationId')
  @Idempotent()
  @BodyLimit(DRAFT_BODY_LIMIT_BYTES)
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Change your draft: company details and the beneficial owners (the list is replaced)',
    status: 200,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async update(
    @Param() params: FranchiseApplicationParamsDto,
    @Body() body: UpdateFranchiseApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const updated = await updateOwnDraft(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(updated.outcome, updated.application);
  }

  @Post('me/franchise-applications/:applicationId/documents')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Attach one of your uploads (POST /v1/me/files) to your draft',
    status: 201,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async attach(
    @Param() params: FranchiseApplicationParamsDto,
    @Body() body: AttachApplicationDocumentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const attached = await attachDocument(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(attached.outcome, attached.application);
  }

  @Delete('me/franchise-applications/:applicationId/documents/:documentId')
  @Idempotent()
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Remove a document from your draft',
    status: 200,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 409, 503],
  })
  async detach(
    @Param() params: ApplicationDocumentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const detached = await detachDocument(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      params.documentId,
    );
    return idempotentResponse(detached.outcome, detached.application);
  }

  @Post('me/franchise-applications/:applicationId/submit')
  @Idempotent()
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Send your complete application to IVU (every document checked and clean)',
    status: 200,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submit(
    @Param() params: FranchiseApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const submitted = await submitApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
    );
    return idempotentResponse(submitted.outcome, submitted.application);
  }

  @Post('me/franchise-applications/:applicationId/withdraw')
  @Idempotent()
  @SelfPermission('franchise.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Withdraw your application before IVU decides',
    status: 200,
    response: FranchiseApplicationSchema,
    errors: [403, 404, 409, 503],
  })
  async withdraw(
    @Param() params: FranchiseApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FranchiseApplication>> {
    const withdrawn = await withdrawApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
    );
    return idempotentResponse(withdrawn.outcome, withdrawn.application);
  }
}
