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
  AcceptPrivacyNoticeRequestSchema,
  ApplicationDocumentPathSchema,
  ApplicationPageSchema,
  ApplicationParamsSchema,
  ApplicationPrivacyNoticeSchema,
  ApplicationSchema,
  AttachAdmissionsDocumentRequestSchema,
  CreateApplicationRequestSchema,
  ListApplicationsQuerySchema,
  SaveApplicationDraftRequestSchema,
  type Application,
  type ApplicationPage,
  type ApplicationPrivacyNotice,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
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
  ADMISSIONS_APPLICANT_CLIENT_IDS,
  ADMISSIONS_KEY_STORE,
} from '../../leads/api/admissions-tokens.js';
import type { ApplicantCaller, ApplicantWrite } from '../application/application-access.js';
import { attachDocument, detachDocument } from '../application/application-documents.js';
import { createApplication } from '../application/create-application.js';
import { listOwnApplications, readOwnApplication } from '../application/own-applications.js';
import { acceptPrivacyNotice, readPrivacyNotice } from '../application/privacy-notice.js';
import { saveDraft } from '../application/save-draft.js';
import { submitApplication } from '../application/submit-application.js';
import { withdrawApplication } from '../application/withdraw-application.js';

// The applicant's routes (Milestone 1 task 24; SRS CMS-ADM-02; milestone
// Decisions 13, 17 and 51). Each has the self rule `admissions.self.apply`
// (any signed-in, active person; never another person's application, which
// answers 404, and an application number alone reads nothing) and is open
// only to the applicant client (Decisions 13): a staff sign-in gets 403.
// State-changing routes need an Idempotency-Key (SRS §19). Strict request
// DTOs from @ivu/contracts (API-4): the person, tenants, statuses, numbers
// and times never come from the body (API-1). Answers hold personal data, so
// they are never cached.

/** Body of POST /v1/me/applications. */
export class CreateApplicationDto extends createZodDto(CreateApplicationRequestSchema) {}
/** Body of PATCH /v1/me/applications/{applicationId}. */
export class SaveApplicationDraftDto extends createZodDto(SaveApplicationDraftRequestSchema) {}
/** Body of POST .../privacy-notice. */
export class AcceptPrivacyNoticeDto extends createZodDto(AcceptPrivacyNoticeRequestSchema) {}
/** Body of POST .../documents. */
export class AttachAdmissionsDocumentDto extends createZodDto(
  AttachAdmissionsDocumentRequestSchema,
) {}
/** Path of one application. */
export class ApplicationParamsDto extends createZodDto(ApplicationParamsSchema) {}
/** Path of one attached document. */
export class ApplicationDocumentPathDto extends createZodDto(ApplicationDocumentPathSchema) {}
/** Query of the application lists. */
export class ListApplicationsQueryDto extends createZodDto(ListApplicationsQuerySchema) {}

/** The draft answers: four short fields and a version. */
const DRAFT_BODY_LIMIT_BYTES = 2 * 1024;
const SMALL_BODY_BYTES = 512;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The applicant's own applications, open to the applicant client only. */
@Controller('me/applications')
export class ApplicantApplicationsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(ADMISSIONS_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
  ) {}

  private applicant(principal: Principal | undefined): ApplicantCaller {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    // Applicants sign in through the applicant client (Decisions 13).
    if (!this.applicantClients.includes(principal.clientId)) {
      throw new ForbiddenException({ code: 'admissions.applicant_client_required' });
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

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Start an application from a published catalog entry (a draft kept on the server)',
    status: 201,
    response: ApplicationSchema,
    errors: [403, 409, 422, 503],
  })
  async create(
    @Body() body: CreateApplicationDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const created = await createApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      body,
    );
    return idempotentResponse(created.outcome, created.application);
  }

  @Get()
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Your own applications, newest first',
    status: 200,
    response: ApplicationPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListApplicationsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<ApplicationPage> {
    const rows = await listOwnApplications(this.api.reader, this.applicant(principal), {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
    return pageOf(rows, query.limit);
  }

  @Get(':applicationId')
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One of your own applications (404 for anyone else’s)',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: ApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<Application> {
    return readOwnApplication(
      this.api.reader,
      this.keyStore,
      this.applicant(principal),
      params.applicationId,
    );
  }

  @Patch(':applicationId')
  @Idempotent()
  @BodyLimit(DRAFT_BODY_LIMIT_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Save your draft answers (409 when another save came first)',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async save(
    @Param() params: ApplicationParamsDto,
    @Body() body: SaveApplicationDraftDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const saved = await saveDraft(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(saved.outcome, saved.application);
  }

  @Get(':applicationId/privacy-notice')
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The privacy notice for your application (the version in effect now)',
    status: 200,
    response: ApplicationPrivacyNoticeSchema,
    errors: [403, 404, 409, 503],
  })
  async notice(
    @Param() params: ApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<ApplicationPrivacyNotice> {
    return readPrivacyNotice(this.api.reader, this.applicant(principal), params.applicationId);
  }

  @Post(':applicationId/privacy-notice')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record that you read this privacy notice version',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async acceptNotice(
    @Param() params: ApplicationParamsDto,
    @Body() body: AcceptPrivacyNoticeDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const accepted = await acceptPrivacyNotice(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(accepted.outcome, accepted.application);
  }

  @Post(':applicationId/documents')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Attach one of your uploads (POST /v1/me/files) to your draft',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async attach(
    @Param() params: ApplicationParamsDto,
    @Body() body: AttachAdmissionsDocumentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const attached = await attachDocument(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      body,
    );
    return idempotentResponse(attached.outcome, attached.application);
  }

  @Delete(':applicationId/documents/:documentId')
  @Idempotent()
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Remove a document from your draft',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 503],
  })
  async detach(
    @Param() params: ApplicationDocumentPathDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const detached = await detachDocument(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
      params.documentId,
    );
    return idempotentResponse(detached.outcome, detached.application);
  }

  @Post(':applicationId/submit')
  @Idempotent()
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Send your complete application (422 names every missing piece)',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submit(
    @Param() params: ApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const submitted = await submitApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
    );
    return idempotentResponse(submitted.outcome, submitted.application);
  }

  @Post(':applicationId/withdraw')
  @Idempotent()
  @SelfPermission('admissions.self.apply')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Withdraw your application before a decision',
    status: 200,
    response: ApplicationSchema,
    errors: [403, 404, 409, 503],
  })
  async withdraw(
    @Param() params: ApplicationParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Application>> {
    const withdrawn = await withdrawApplication(
      this.api.writer,
      this.keyStore,
      this.write(principal, idempotency),
      params.applicationId,
    );
    return idempotentResponse(withdrawn.outcome, withdrawn.application);
  }
}
