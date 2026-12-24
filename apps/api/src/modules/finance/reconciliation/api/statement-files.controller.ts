import { Body, Controller, Get, Inject, NotFoundException, Param, Post } from '@nestjs/common';
import {
  FileSchema,
  FileUploadSchema,
  ReconciliationTenantParamsSchema,
  StatementFileParamsSchema,
  StatementFileUploadRequestSchema,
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
import {
  completeUpload,
  createUpload,
  readFileRecord,
  type FileCaller,
  type ObjectStorage,
} from '../../../files/index.js';
import { GuardResultMissingError } from '../../shared/application/finance-access.js';
import { RECONCILIATION_FILE_STORAGE } from './reconciliation.controller.js';

// Uploads of provider statement files (Milestone 1 task 32; FINF-05; data
// model 2.2 `files`). The HQ finance officer uploads the statement through
// these finance routes, checked on `finance.reconciliation.manage`, so the
// HQ finance roles keep finance codes only (owner decision on PR #62, DM-2)
// instead of the generic core.file permissions. The work is the files
// module's: the purpose `finance.provider_statement` and the type `text/csv`
// are fixed here, never chosen by the client; the bytes go straight to S3
// with the presigned POST, and the worker checks size, SHA-256, malware and
// plain text before the import may read them.

/** Path of the book's statement file routes. */
export class StatementFileTenantParamsDto extends createZodDto(ReconciliationTenantParamsSchema) {}
/** Path of one statement file. */
export class StatementFileParamsDto extends createZodDto(StatementFileParamsSchema) {}
/** Body of POST .../provider-statement-files. */
export class StatementFileUploadDto extends createZodDto(StatementFileUploadRequestSchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** Two short fields (API-4). */
const UPLOAD_BODY = 2 * 1024;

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

@Controller('tenants/:tenantId/provider-statement-files')
export class StatementFilesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(RECONCILIATION_FILE_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(UPLOAD_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @ApiRoute({
    summary: 'Start the upload of a provider statement file (CSV): a short-lived presigned POST',
    status: 201,
    response: FileUploadSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Param() params: StatementFileTenantParamsDto,
    @Body() body: StatementFileUploadDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileUpload>> {
    const created = await createUpload(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      idempotency: idempotencyOf(idempotency),
      body: {
        purpose: 'finance.provider_statement',
        contentType: 'text/csv',
        sizeBytes: body.sizeBytes,
        sha256: body.sha256,
      },
    });
    return idempotentResponse(created.outcome, created.upload);
  }

  @Post(':fileId/complete')
  @Idempotent()
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @ApiRoute({
    summary:
      'Say the statement upload is done; the server then checks size, hash, type and malware',
    status: 200,
    response: FileSchema,
    errors: [403, 404, 409, 503],
  })
  async complete(
    @Param() params: StatementFileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<FileRecord>> {
    const caller = callerOf(principal, authorization);
    // Only statement files go through these routes (404 like another's file).
    await this.statementFile(caller, params.tenantId, params.fileId);
    const completed = await completeUpload(this.api.writer, {
      caller,
      tenantId: params.tenantId,
      fileId: params.fileId,
      idempotency: idempotencyOf(idempotency),
    });
    return idempotentResponse(completed.outcome, completed.file);
  }

  @Get(':fileId')
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @ApiRoute({
    summary: "Read your own statement upload's check status (never its bytes)",
    status: 200,
    response: FileSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: StatementFileParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileRecord> {
    return this.statementFile(callerOf(principal, authorization), params.tenantId, params.fileId);
  }

  /** The caller's own upload of a statement file, or 404. */
  private async statementFile(
    caller: FileCaller,
    tenantId: string,
    fileId: string,
  ): Promise<FileRecord> {
    const record = await readFileRecord(this.api.writer, caller, tenantId, fileId);
    if (record.purpose !== 'finance.provider_statement') throw new NotFoundException();
    return record;
  }
}
