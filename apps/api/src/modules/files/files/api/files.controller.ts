import { Body, Controller, Get, Inject, Param, Post } from '@nestjs/common';
import {
  CreateFileUploadRequestSchema,
  FileDownloadSchema,
  FileParamsSchema,
  FileSchema,
  FileTenantParamsSchema,
  FileUploadSchema,
  type FileDownload,
  type FileRecord,
  type FileUpload,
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
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import type { FileCaller } from '../application/file-access.js';
import {
  completeUpload,
  createUpload,
  issueDownload,
  readFileRecord,
} from '../application/file-uploads.js';
import { FILE_OBJECT_STORAGE } from './files-tokens.js';

// The file routes (Milestone 1 task 6). Each declares its permission rule on
// the path's tenant (SEC-02; OpenFGA decides, 404 outside the caller's
// scope), strict request DTOs from @ivu/contracts (API-4) and its response
// contract. The upload and completion need an Idempotency-Key (SRS §19,
// D13). The API never receives file bytes: they go straight to S3 with the
// presigned POST, so the request bodies stay small. Presigning makes no S3
// call and is done after the transaction.

/** Body of POST /v1/tenants/{tenantId}/files. */
export class CreateFileUploadDto extends createZodDto(CreateFileUploadRequestSchema) {}
/** Path of the tenant's files. */
export class FileTenantParamsDto extends createZodDto(FileTenantParamsSchema) {}
/** Path of one file. */
export class FileParamsDto extends createZodDto(FileParamsSchema) {}

/** The largest upload request: four short fields (API-4). */
const UPLOAD_BODY_LIMIT_BYTES = 2 * 1024;

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): FileCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds, grants: access.grants };
}

function idempotencyOf(request: IdempotencyRequest | undefined): IdempotencyRequest {
  if (request === undefined) throw new GuardResultMissingError('no idempotency request');
  return request;
}

/** The file routes (Milestone 1 task 6), under the path's tenant. */
@Controller('tenants/:tenantId/files')
export class FilesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(FILE_OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(UPLOAD_BODY_LIMIT_BYTES)
  @RequirePermission('core.file.upload', { type: 'tenant', from: 'param', name: 'tenantId' })
  @ApiRoute({
    summary: 'Start a file upload: returns a short-lived presigned S3 POST for the declared bytes',
    status: 201,
    response: FileUploadSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Param() params: FileTenantParamsDto,
    @Body() body: CreateFileUploadDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileUpload>> {
    const created = await createUpload(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      idempotency: idempotencyOf(idempotency),
      body,
    });
    return idempotentResponse(created.outcome, created.upload);
  }

  @Post(':fileId/complete')
  @Idempotent()
  @RequirePermission('core.file.upload', { type: 'tenant', from: 'param', name: 'tenantId' })
  @ApiRoute({
    summary: 'Say the upload is done; the server then checks size, hash, type and malware',
    status: 200,
    response: FileSchema,
    errors: [403, 404, 409, 503],
  })
  async complete(
    @Param() params: FileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileRecord>> {
    const completed = await completeUpload(this.api.writer, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      fileId: params.fileId,
      idempotency: idempotencyOf(idempotency),
    });
    return idempotentResponse(completed.outcome, completed.file);
  }

  @Get(':fileId')
  @RequirePermission('core.file.read', { type: 'tenant', from: 'param', name: 'tenantId' })
  @ApiRoute({
    summary: "Read your own upload's record and check status (never its bytes)",
    status: 200,
    response: FileSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: FileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileRecord> {
    return readFileRecord(
      this.api.reader,
      callerOf(principal, authorization),
      params.tenantId,
      params.fileId,
    );
  }

  @Get(':fileId/download')
  @RequirePermission('core.file.read', { type: 'tenant', from: 'param', name: 'tenantId' })
  @ApiRoute({
    summary:
      'Get a short-lived presigned download of your own checked, clean upload (attachment, stored type)',
    status: 200,
    response: FileDownloadSchema,
    errors: [403, 404, 409, 503],
  })
  async download(
    @Param() params: FileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    // The writer: the read is audited in the same transaction (SEC-07).
    return issueDownload(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      fileId: params.fileId,
      route: 'GET /v1/tenants/:tenantId/files/:fileId/download',
    });
  }
}
