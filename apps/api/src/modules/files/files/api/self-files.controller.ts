import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import {
  CreateSelfFileUploadRequestSchema,
  FileSchema,
  FileUploadSchema,
  SelfFileParamsSchema,
  type FileRecord,
  type FileUpload,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import {
  completeSelfUpload,
  createSelfUpload,
  readSelfFileRecord,
  type SelfFileCaller,
} from '../application/self-file-uploads.js';
import {
  FILE_APPLICANT_CLIENT_IDS,
  FILE_OBJECT_STORAGE,
  FILE_SENSITIVE_UPLOADS,
} from './files-tokens.js';

// The caller's own uploads (Milestone 1 task 19; FMS-05; decision log
// 2026-12-22): a franchise applicant, who holds no tenant role, uploads the
// documents of their application here. Each route has the self rule
// `core.self.upload_file` (any signed-in, active person; never another
// person's file) and is open only to the applicant client (milestone
// Decisions 13): a staff sign-in gets 403. The bytes go straight to S3 with
// the presigned POST and are checked by the worker like every upload (size,
// SHA-256, malware scan, magic bytes); the file is attachable once it is
// `available`.

/** Body of POST /v1/me/files. */
export class CreateSelfFileUploadDto extends createZodDto(CreateSelfFileUploadRequestSchema) {}
/** Path of one of the caller's files. */
export class SelfFileParamsDto extends createZodDto(SelfFileParamsSchema) {}

/** The largest upload request: four short fields (API-4). */
const UPLOAD_BODY_LIMIT_BYTES = 2 * 1024;

/** Thrown when a route runs without the guard's principal (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The caller's own uploads, open to the applicant client only. */
@Controller('me/files')
export class SelfFilesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(FILE_OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(FILE_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
    @Inject(FILE_SENSITIVE_UPLOADS) private readonly sensitiveUploads: boolean,
  ) {}

  private selfCaller(principal: Principal | undefined): SelfFileCaller {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    // Applicants sign in through the applicant client (Decisions 13).
    if (!this.applicantClients.includes(principal.clientId)) {
      throw new ForbiddenException({ code: 'files.applicant_client_required' });
    }
    return { personId: principal.personId };
  }

  @Post()
  @Idempotent()
  @BodyLimit(UPLOAD_BODY_LIMIT_BYTES)
  @SelfPermission('core.self.upload_file')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Start an upload of your own document: returns a short-lived presigned S3 POST',
    status: 201,
    response: FileUploadSchema,
    errors: [403, 409, 422, 503],
  })
  async create(
    @Body() body: CreateSelfFileUploadDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileUpload>> {
    if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
    const created = await createSelfUpload(this.api.writer, this.storage, {
      caller: this.selfCaller(principal),
      idempotency,
      body,
      sensitiveUploads: this.sensitiveUploads,
    });
    return idempotentResponse(created.outcome, created.upload);
  }

  @Post(':fileId/complete')
  @Idempotent()
  @SelfPermission('core.self.upload_file')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Say your upload is done; the server then checks size, hash, type and malware',
    status: 200,
    response: FileSchema,
    errors: [403, 404, 409, 503],
  })
  async complete(
    @Param() params: SelfFileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileRecord>> {
    if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
    const completed = await completeSelfUpload(this.api.writer, {
      caller: this.selfCaller(principal),
      fileId: params.fileId,
      idempotency,
    });
    return idempotentResponse(completed.outcome, completed.file);
  }

  @Get(':fileId')
  @SelfPermission('core.self.upload_file')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Read your own upload's record and check status (never its bytes)",
    status: 200,
    response: FileSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: SelfFileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<FileRecord> {
    return readSelfFileRecord(this.api.reader, this.selfCaller(principal), params.fileId);
  }
}
