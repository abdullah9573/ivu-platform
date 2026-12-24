import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApproveLetterRequestSchema,
  LetterDownloadSchema,
  LetterParamsSchema,
  LetterQueuePageSchema,
  LetterQueueQuerySchema,
  LetterVerificationSchema,
  OwnLetterListSchema,
  OwnLetterSchema,
  RegistrarLetterSchema,
  RejectLetterRequestSchema,
  RequestLetterRequestSchema,
  RevokeLetterRequestSchema,
  VerifyLetterRequestSchema,
  type LetterDownload,
  type LetterQueuePage,
  type LetterVerification,
  type OwnLetter,
  type OwnLetterList,
  type RegistrarLetter,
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
  PERSONAL_DATA_KEY_STORE,
  PublicRoute,
  RequirePermission,
  RequireStepUp,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { ObjectStorage, ObjectWriter } from '../../../files/index.js';
import { LetterVerificationLimiter, verifyLetter } from '../application/letter-verification.js';
import {
  approveLetter,
  issueOwnLetterDownload,
  listLetterQueue,
  listOwnLetters,
  readRegistrarLetter,
  rejectLetter,
  requestLetter,
  revokeLetter,
  type LetterCaller,
} from '../application/letters.js';

// Enrolment letters (Milestone 1 task 58; SRS CMS-SIS-06, CMS-AWARD-03).
//
// - The student, under /v1/students/me/enrolment-letters (self rule
//   `sis.letter.request`, the `student` role's catalog code; the database
//   checks again that the caller is the enrollment's student): asks for a
//   letter, lists their own and downloads an issued one.
// - The registrar, under /v1/enrolment-letters (`sis.letter.approve` on the
//   HQ object; the database checks a standard grant again and that the
//   caller is not the student): the queue, one letter with its facts,
//   approval (fresh step-up: it issues an official document), rejection and
//   revocation (fresh step-up).
// - Anyone, at POST /v1/enrolment-letter-verifications (public, rate
//   limited): valid, revoked or unknown for a reference, nothing else. A
//   POST, so the reference never sits in a URL or an access log.
//
// State-changing routes need an Idempotency-Key.

/** The file storage of enrolment letters: signed downloads and the generated objects. */
export const LETTER_FILE_STORAGE = Symbol('LETTER_FILE_STORAGE');
/** The limits of the public check, one per process. */
export const LETTER_VERIFICATION_LIMITER = Symbol('LETTER_VERIFICATION_LIMITER');

/** Body of a letter request. */
export class RequestLetterDto extends createZodDto(RequestLetterRequestSchema) {}
/** Path of one letter. */
export class LetterParamsDto extends createZodDto(LetterParamsSchema) {}
/** Query of the registrar's queue. */
export class LetterQueueQueryDto extends createZodDto(LetterQueueQuerySchema) {}
/** Body of an approval. */
export class ApproveLetterDto extends createZodDto(ApproveLetterRequestSchema) {}
/** Body of a rejection. */
export class RejectLetterDto extends createZodDto(RejectLetterRequestSchema) {}
/** Body of a revocation. */
export class RevokeLetterDto extends createZodDto(RevokeLetterRequestSchema) {}
/** Body of the public check. */
export class VerifyLetterDto extends createZodDto(VerifyLetterRequestSchema) {}

/** A few short fields (API-4). */
const SMALL_BODY = 1024;

/** Thrown when a route runs without the guards' results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function personOf(principal: Principal | undefined): string {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return principal.personId;
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): LetterCaller {
  const personId = personOf(principal);
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId, tenantIds: access.tenantIds };
}

function idempotencyOf(idempotency: IdempotencyRequest | undefined): IdempotencyRequest {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return idempotency;
}

/** The student's own letters. */
@Controller('students/me/enrolment-letters')
export class OwnLettersController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(LETTER_FILE_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @SelfPermission('sis.letter.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Ask for an enrolment letter about one of your own active enrollments',
    status: 201,
    response: OwnLetterSchema,
    errors: [403, 404, 409, 422],
  })
  async request(
    @Body() body: RequestLetterDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<OwnLetter>> {
    const done = await requestLetter(
      this.api.writer,
      { caller: { personId: personOf(principal) }, idempotency: idempotencyOf(idempotency) },
      body,
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Get()
  @SelfPermission('sis.letter.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Your own enrolment letters, newest first',
    status: 200,
    response: OwnLetterListSchema,
    errors: [403],
  })
  list(@CurrentPrincipal() principal: Principal | undefined): Promise<OwnLetterList> {
    return listOwnLetters(this.api.reader, personOf(principal));
  }

  @Get(':letterId/download')
  @SelfPermission('sis.letter.request')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'A short-lived link to one of your own issued letters, once its file is checked',
    status: 200,
    response: LetterDownloadSchema,
    errors: [403, 404, 409],
  })
  download(
    @Param() params: LetterParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<LetterDownload> {
    return issueOwnLetterDownload(this.api.writer, this.storage, {
      personId: personOf(principal),
      letterId: params.letterId,
      route: 'GET /v1/students/me/enrolment-letters/:letterId/download',
    });
  }
}

/** The registrar's letters. */
@Controller('enrolment-letters')
export class RegistrarLettersController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PERSONAL_DATA_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(LETTER_FILE_STORAGE) private readonly writer: ObjectWriter,
  ) {}

  @Get()
  @RequirePermission('sis.letter.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The enrolment letters of one status, newest first (keyset pages)',
    status: 200,
    response: LetterQueuePageSchema,
    errors: [403, 404, 422],
  })
  queue(
    @Query() query: LetterQueueQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LetterQueuePage> {
    return listLetterQueue(this.api.reader, callerOf(principal, authorization), {
      status: query.status,
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  @Get(':letterId')
  @RequirePermission('sis.letter.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One enrolment letter with the facts it states, or would state today',
    status: 200,
    response: RegistrarLetterSchema,
    errors: [403, 404],
  })
  read(
    @Param() params: LetterParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RegistrarLetter> {
    return readRegistrarLetter(
      this.api.writer,
      this.keyStore,
      callerOf(principal, authorization),
      params.letterId,
      'GET /v1/enrolment-letters/:letterId',
    );
  }

  @Post(':letterId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.letter.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve a requested letter: it is generated from the record and issued',
    status: 200,
    response: RegistrarLetterSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: LetterParamsDto,
    @Body() body: ApproveLetterDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RegistrarLetter>> {
    const done = await approveLetter(
      this.api.writer,
      { keyStore: this.keyStore, writer: this.writer },
      { caller: callerOf(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.letterId,
      body.rowVersion,
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post(':letterId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('sis.letter.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a requested letter with a reason code',
    status: 200,
    response: RegistrarLetterSchema,
    errors: [403, 404, 409, 422],
  })
  async reject(
    @Param() params: LetterParamsDto,
    @Body() body: RejectLetterDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RegistrarLetter>> {
    const done = await rejectLetter(
      this.api.writer,
      { caller: callerOf(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.letterId,
      body,
    );
    return idempotentResponse(done.outcome, done.body);
  }

  @Post(':letterId/revoke')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('sis.letter.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Revoke an issued letter; the public check answers revoked from then on',
    status: 200,
    response: RegistrarLetterSchema,
    errors: [403, 404, 409, 422],
  })
  async revoke(
    @Param() params: LetterParamsDto,
    @Body() body: RevokeLetterDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RegistrarLetter>> {
    const done = await revokeLetter(
      this.api.writer,
      { caller: callerOf(principal, authorization), idempotency: idempotencyOf(idempotency) },
      params.letterId,
      body,
    );
    return idempotentResponse(done.outcome, done.body);
  }
}

/** The public check of a letter reference. */
@Controller('enrolment-letter-verifications')
export class LetterVerificationController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(LETTER_VERIFICATION_LIMITER) private readonly limiter: LetterVerificationLimiter,
  ) {}

  @Post()
  @HttpCode(200)
  @PublicRoute()
  @BodyLimit(256)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Check an enrolment letter reference: valid, revoked or unknown, nothing else',
    status: 200,
    response: LetterVerificationSchema,
    errors: [422, 503],
  })
  verify(@Body() body: VerifyLetterDto): Promise<LetterVerification> {
    return verifyLetter(this.api.reader, this.limiter, body.reference);
  }
}
