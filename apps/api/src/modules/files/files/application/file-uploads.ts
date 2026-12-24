import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { CreateFileUploadRequest, FileDownload, FileRecord } from '@ivu/contracts';
import {
  executeIdempotent,
  withTransactionContext,
  writeOutboxEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { filePurpose, type FilePurposeDefinition } from '../domain/file-purposes.js';
import { holdsAnyPermission } from './purpose-access.js';
import { downloadFileName } from '../domain/object-key.js';
import {
  insertFile,
  markUploaded,
  readFile,
  toFileRecord,
  type FileRow,
} from '../infrastructure/file-store.js';
import {
  DOWNLOAD_WINDOW_SECONDS,
  UPLOAD_WINDOW_SECONDS,
  audit,
  checkUploadContent,
  fileContext,
  isGenerated,
  presignCreatedUpload,
  type CompletedUpload,
  type CreatedUpload,
  type FileCaller,
  type UploadStep,
} from './file-access.js';

// The file routes' work (Milestone 1 task 6; data model 2.2 `files`; SRS
// §19; database design D3, D11, D13; threat model API-1, API-2, TOP-1).
//
// - Upload: the purpose decides module, class, retention, allowed types,
//   size limit and who may upload for it (purpose-access.ts); the row is
//   inserted (the database builds the key under the tenant prefix) with an
//   audit event, once per Idempotency-Key; then a presigned POST that signs
//   the key, the type and the exact length is made for the rest of the
//   row's upload window. Presigning makes no S3 call and is done after the
//   transaction.
// - Complete: only the uploader (404 for anyone else, like a read), only
//   once; the outbox event starts the worker's checks (no S3 call in the
//   request, D13).
// - Download: only an `available` file (clean scan, pinned version); the
//   audit event is committed before the presigned GET is made, after the
//   transaction and with no S3 call.
// - A replay of an upload request after its window closed answers 409
//   `files.upload_window_closed` instead of the stored 201: a new signature
//   would extend the window (deliberate idempotency exception, decision log
//   2026-12-21).
//
// Until the module tasks add object-level rules per purpose (tasks 19, 20
// and 24), the generic read and download routes serve a file only to the
// person who uploaded it (security review of task 6, finding 1): a tenant
// permission alone never opens every document of every purpose. Any other
// caller gets 404, as for a file of another tenant.
//
// The caller is the verified person and the tenant is the path's, which
// the policy guard checked against OpenFGA; the transaction scope is that
// one tenant only, and the tenant must be in the caller's server-side scope
// (TEN-01). Another tenant's file id answers 404 (API-2).

/** Starts an upload: the file row, then a presigned POST for its window. */
export async function createUpload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: FileCaller;
    readonly tenantId: string;
    readonly idempotency: IdempotencyRequest;
    readonly body: CreateFileUploadRequest;
    /** The clock of the grant check and the upload window; defaults to the system clock. */
    readonly now?: () => Date;
  },
): Promise<CreatedUpload> {
  const { body, caller, tenantId } = input;
  const now = input.now ?? (() => new Date());
  const purpose = filePurpose(body.purpose);
  // Only the server writes a generated purpose (task 58, storeGeneratedFile()).
  if (purpose.generated === true) {
    throw new ForbiddenException({ code: 'files.purpose_not_allowed' });
  }
  checkUploadContent(purpose, body);
  const context = fileContext(caller, tenantId);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId, principalId: caller.personId },
    (tx) => insertUpload(tx, { ...input, now }, purpose),
  );
  return presignCreatedUpload(db, storage, { context, tenantId, outcome, now });
}

/**
 * The upload's transaction: the caller must hold one of the purpose's upload
 * permissions on the tenant, then the row and its audit event.
 */
async function insertUpload(
  tx: ContextTransaction,
  input: {
    readonly caller: FileCaller;
    readonly tenantId: string;
    readonly idempotency: IdempotencyRequest;
    readonly body: CreateFileUploadRequest;
    readonly now: () => Date;
  },
  purpose: FilePurposeDefinition,
): Promise<UploadStep> {
  const { body, caller, tenantId, now } = input;
  const allowed = await holdsAnyPermission(tx, {
    grants: caller.grants,
    tenantId,
    permissions: purpose.uploadPermissions,
    now: now(),
  });
  if (!allowed) throw new ForbiddenException({ code: 'files.purpose_not_allowed' });
  const row = await insertFile(tx, {
    tenantId,
    purpose: body.purpose,
    module: purpose.module,
    classification: purpose.classification,
    retentionCategory: purpose.retentionCategory,
    contentType: body.contentType,
    sizeBytes: body.sizeBytes,
    sha256Hex: body.sha256,
    uploadedBy: caller.personId,
    uploadWindowSeconds: UPLOAD_WINDOW_SECONDS,
  });
  await audit(tx, {
    tenantId,
    personId: caller.personId,
    action: 'core.file.upload_requested',
    category: 'api_activity',
    fileId: row.id,
    route: input.idempotency.route,
  });
  return {
    result: { statusCode: 201, resourceType: 'core.file', resourceId: row.id },
    value: row.id,
  };
}

/** Marks the upload done (uploader only, once) and starts the worker's checks. */
export async function completeUpload(
  db: Database,
  input: {
    readonly caller: FileCaller;
    readonly tenantId: string;
    readonly fileId: string;
    readonly idempotency: IdempotencyRequest;
  },
): Promise<CompletedUpload> {
  const { caller, tenantId, fileId } = input;
  const context = fileContext(caller, tenantId);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId, principalId: caller.personId },
    async (tx) => {
      const row = await readFile(tx, tenantId, fileId);
      // Another person's upload answers 404 like a missing file, so its
      // existence is not revealed (security review S3).
      if (row === undefined || row.uploadedBy !== caller.personId || isGenerated(row)) {
        throw new NotFoundException();
      }
      if (row.status !== 'awaiting_upload' || !(await markUploaded(tx, tenantId, fileId))) {
        throw new ConflictException({ code: 'files.upload_already_completed' });
      }
      await writeOutboxEvent(tx, {
        tenantId,
        actor: { type: 'person', id: caller.personId },
        eventType: 'core.file.uploaded',
        aggregateType: 'core.file',
        aggregateId: fileId,
        payload: { file_id: fileId },
      });
      await audit(tx, {
        tenantId,
        personId: caller.personId,
        action: 'core.file.uploaded',
        category: 'api_activity',
        fileId,
        route: input.idempotency.route,
      });
      return {
        result: { statusCode: 200, resourceType: 'core.file', resourceId: fileId },
        value: fileId,
      };
    },
  );
  return { outcome, file: await readFileRecord(db, caller, tenantId, fileId) };
}

async function readRow(
  db: Database,
  caller: FileCaller,
  tenantId: string,
  fileId: string,
): Promise<FileRow> {
  const row = await withTransactionContext(db, fileContext(caller, tenantId), (tx) =>
    readFile(tx, tenantId, fileId),
  );
  if (row === undefined || row.uploadedBy !== caller.personId || isGenerated(row)) {
    throw new NotFoundException();
  }
  return row;
}

/** One file of the path's tenant, or 404. */
export async function readFileRecord(
  db: Database,
  caller: FileCaller,
  tenantId: string,
  fileId: string,
): Promise<FileRecord> {
  return toFileRecord(await readRow(db, caller, tenantId, fileId));
}

/**
 * A presigned GET of an available file (clean scan, pinned version), as an
 * attachment with the stored type; 409 for any other file: pending, scan
 * errors and rejected files are never downloadable (fail closed).
 */
export async function issueDownload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: FileCaller;
    readonly tenantId: string;
    readonly fileId: string;
    readonly route: string;
  },
): Promise<FileDownload> {
  const { caller, tenantId, fileId } = input;
  const row = await withTransactionContext(db, fileContext(caller, tenantId), async (tx) => {
    const found = await readFile(tx, tenantId, fileId);
    if (found === undefined || found.uploadedBy !== caller.personId || isGenerated(found)) {
      throw new NotFoundException();
    }
    if (found.status !== 'available' || found.scanStatus !== 'clean' || found.versionId === null) {
      throw new ConflictException({ code: 'files.not_available' });
    }
    // The read is on record before anyone can use the link (SEC-07).
    await audit(tx, {
      tenantId,
      personId: caller.personId,
      action: 'core.file.download_issued',
      category: 'data_access',
      fileId,
      route: input.route,
    });
    return found;
  });
  const get = await storage.presignDownload({
    key: row.key,
    versionId: row.versionId!,
    contentType: row.contentType,
    fileName: downloadFileName(row.id, row.contentType),
    expiresInSeconds: DOWNLOAD_WINDOW_SECONDS,
  });
  return { url: get.url, expiresAt: get.expiresAt.toISOString() };
}
