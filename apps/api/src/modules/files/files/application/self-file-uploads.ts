import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { CreateSelfFileUploadRequest, FileRecord } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  SELF_UPLOAD_LOCK_CLASS,
  executeIdempotent,
  withTransactionContext,
  writeOutboxEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { filePurpose, type FilePurposeDefinition } from '../domain/file-purposes.js';
import {
  insertFile,
  markUploaded,
  readFile,
  toFileRecord,
  type FileRow,
} from '../infrastructure/file-store.js';
import {
  UPLOAD_WINDOW_SECONDS,
  audit,
  checkUploadContent,
  presignCreatedUpload,
  type CompletedUpload,
  type CreatedUpload,
  type UploadStep,
} from './file-access.js';

// ---------------------------------------------------------------------------
// Self-scope uploads (Milestone 1 task 19; FMS-05; data model 2.19.5;
// migration 20261222110400)
// ---------------------------------------------------------------------------
//
// A person with no tenant role (a franchise applicant) uploads their own
// documents of a self purpose. The rows live on the HQ tenant with the caller
// as uploader and owner; the transaction has no tenant scope, only the
// person, and the database's self policies admit exactly these rows. The
// worker checks the bytes like any other upload (size, SHA-256, malware scan,
// magic bytes). A person may start at most SELF_UPLOADS_PER_DAY uploads in
// 24 hours (abuse limit, decision log 2026-12-22), counted under a per-person
// advisory lock so parallel requests cannot pass it together.

/** Uploads one person may start in 24 hours through the self routes. */
export const SELF_UPLOADS_PER_DAY = 30;
/**
 * Uploads one person may start in 30 days: bounds the storage one account
 * can fill (security review of task 19); unattached files are removed by
 * the retention work of the franchise_application category.
 */
export const SELF_UPLOADS_PER_30_DAYS = 100;

/** The verified caller of a self route: a person, no tenant scope. */
export interface SelfFileCaller {
  readonly personId: string;
}

function selfContext(caller: SelfFileCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/** Starts an upload of the caller's own document: the row, then a presigned POST. */
export async function createSelfUpload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly caller: SelfFileCaller;
    readonly idempotency: IdempotencyRequest;
    readonly body: CreateSelfFileUploadRequest;
    readonly now?: () => Date;
    /**
     * Whether this process may take sensitive uploads (an identity
     * document, task 24): only where the upload policy can name the
     * sensitive class's KMS key, which comes with the AWS key setup
     * (TODO(M1-14)); development and test only until then. Fails closed.
     */
    readonly sensitiveUploads?: boolean;
  },
): Promise<CreatedUpload> {
  const { body, caller } = input;
  const now = input.now ?? (() => new Date());
  const purpose = filePurpose(body.purpose);
  if (purpose.selfUpload !== true) {
    throw new ForbiddenException({ code: 'files.purpose_not_allowed' });
  }
  if (purpose.classification === 'sensitive' && input.sensitiveUploads !== true) {
    throw new ServiceUnavailableException({ code: 'files.sensitive_uploads_unavailable' });
  }
  checkUploadContent(purpose, body);
  const context = selfContext(caller);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
    (tx) => insertSelfUpload(tx, caller, purpose, body, input.idempotency.route),
  );
  return presignCreatedUpload(db, storage, { context, tenantId: HQ_TENANT_ID, outcome, now });
}

/**
 * The self upload's transaction: under the caller's lock, the abuse limits,
 * then the row on the HQ tenant with the caller as uploader and owner.
 */
async function insertSelfUpload(
  tx: ContextTransaction,
  caller: SelfFileCaller,
  purpose: FilePurposeDefinition,
  body: CreateSelfFileUploadRequest,
  route: string,
): Promise<UploadStep> {
  // One person's self uploads are counted and inserted one at a time
  // (advisory key 9, a keyed class): parallel requests cannot all pass
  // the cap (commit security review of task 19). Held to commit.
  await tx.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(${SELF_UPLOAD_LOCK_CLASS}::int,
              pg_catalog.hashtext(${caller.personId}))`,
  );
  const counted = await tx.execute<{ day: number; month: number }>(
    sql`SELECT count(*) FILTER (WHERE f.created_at > now() - interval '24 hours')::int AS day,
                   count(*)::int AS month
              FROM core.files f
             WHERE f.tenant_id = ${HQ_TENANT_ID}::uuid AND f.uploaded_by = ${caller.personId}::uuid
               AND f.created_at > now() - interval '30 days'`,
  );
  const started = counted.rows[0];
  if (
    (started?.day ?? 0) >= SELF_UPLOADS_PER_DAY ||
    (started?.month ?? 0) >= SELF_UPLOADS_PER_30_DAYS
  ) {
    throw new HttpException({ code: 'files.self_upload_limit' }, HttpStatus.TOO_MANY_REQUESTS);
  }
  const row = await insertFile(tx, {
    tenantId: HQ_TENANT_ID,
    purpose: body.purpose,
    module: purpose.module,
    classification: purpose.classification,
    retentionCategory: purpose.retentionCategory,
    contentType: body.contentType,
    sizeBytes: body.sizeBytes,
    sha256Hex: body.sha256,
    uploadedBy: caller.personId,
    ownerPersonId: caller.personId,
    uploadWindowSeconds: UPLOAD_WINDOW_SECONDS,
  });
  await audit(tx, {
    tenantId: HQ_TENANT_ID,
    personId: caller.personId,
    action: 'core.file.upload_requested',
    category: 'api_activity',
    fileId: row.id,
    route,
  });
  return {
    result: { statusCode: 201, resourceType: 'core.file', resourceId: row.id },
    value: row.id,
  };
}

/** One of the caller's own self files, or 404 (another person's file looks missing). */
async function readSelfRow(
  tx: ContextTransaction,
  caller: SelfFileCaller,
  fileId: string,
): Promise<FileRow> {
  const row = await readFile(tx, HQ_TENANT_ID, fileId);
  if (
    row === undefined ||
    row.uploadedBy !== caller.personId ||
    filePurpose(row.purpose).selfUpload !== true
  ) {
    throw new NotFoundException();
  }
  return row;
}

/** Marks the caller's own upload done (once) and starts the worker's checks. */
export async function completeSelfUpload(
  db: Database,
  input: {
    readonly caller: SelfFileCaller;
    readonly fileId: string;
    readonly idempotency: IdempotencyRequest;
  },
): Promise<CompletedUpload> {
  const { caller, fileId } = input;
  const context = selfContext(caller);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
    async (tx) => {
      const row = await readSelfRow(tx, caller, fileId);
      if (row.status !== 'awaiting_upload' || !(await markUploaded(tx, HQ_TENANT_ID, fileId))) {
        throw new ConflictException({ code: 'files.upload_already_completed' });
      }
      await writeOutboxEvent(tx, {
        tenantId: HQ_TENANT_ID,
        actor: { type: 'person', id: caller.personId },
        eventType: 'core.file.uploaded',
        aggregateType: 'core.file',
        aggregateId: fileId,
        payload: { file_id: fileId },
      });
      await audit(tx, {
        tenantId: HQ_TENANT_ID,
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
  return { outcome, file: await readSelfFileRecord(db, caller, fileId) };
}

/** The caller's own self file record (status and checks, never the bytes), or 404. */
export async function readSelfFileRecord(
  db: Database,
  caller: SelfFileCaller,
  fileId: string,
): Promise<FileRecord> {
  return toFileRecord(
    await withTransactionContext(db, selfContext(caller), (tx) => readSelfRow(tx, caller, fileId)),
  );
}
