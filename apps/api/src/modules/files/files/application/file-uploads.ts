import { createHash, timingSafeEqual } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  CreateFileUploadRequest,
  CreateSelfFileUploadRequest,
  FileDownload,
  FilePurpose,
  FileRecord,
  FileUpload,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  SELF_UPLOAD_LOCK_CLASS,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  writeOutboxEvent,
  type ContextTransaction,
  type Database,
  type GlobalScopeGrant,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { filePurpose } from '../domain/file-purposes.js';
import { holdsAnyPermission } from './purpose-access.js';
import { downloadFileName } from '../domain/object-key.js';
import {
  insertFile,
  markUploaded,
  readFile,
  toFileRecord,
  type FileRow,
} from '../infrastructure/file-store.js';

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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How long a presigned upload works. */
export const UPLOAD_WINDOW_SECONDS = 5 * 60;

/** How long a presigned download works: just long enough to start it. */
export const DOWNLOAD_WINDOW_SECONDS = 60;

/** The verified caller and their server-side scope. */
export interface FileCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
  /** The caller's current grants (loadCallerAccess), for the per-purpose rule. */
  readonly grants: readonly GlobalScopeGrant[];
}

/**
 * A file of a generated purpose (Milestone 1 task 58): its module serves it
 * under its own rules, never these generic routes, so the server-side
 * uploader (the approving registrar) cannot fetch it here.
 */
function isGenerated(row: FileRow): boolean {
  return filePurpose(row.purpose).generated === true;
}

/** The transaction context of a file route: the path's tenant only. */
function fileContext(caller: FileCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule
  // even if a route were wired without it.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

function audit(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly category: 'data_access' | 'api_activity';
    readonly fileId: string;
    readonly route: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: input.category,
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: 'core.file', id: input.fileId, tenantId: input.tenantId },
    // The audit column takes the route template only, without the method
    // (`events_route_format`); the idempotency route is `POST /v1/...`.
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** A new or replayed upload. */
export interface CreatedUpload {
  readonly outcome: IdempotentOutcome<string>;
  readonly upload: FileUpload;
}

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
  if (!purpose.contentTypes.includes(body.contentType)) {
    throw new UnprocessableEntityException({ code: 'files.type_not_allowed' });
  }
  if (body.sizeBytes > purpose.maxBytes) {
    throw new UnprocessableEntityException({ code: 'files.too_large' });
  }
  const context = fileContext(caller, tenantId);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId, principalId: caller.personId },
    async (tx) => {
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
    },
  );
  const fileId = outcome.result.resourceId;
  if (fileId === null) throw new Error('files.create_result_invalid');
  const row = await withTransactionContext(db, context, (tx) => readFile(tx, tenantId, fileId));
  if (row === undefined) throw new Error('files.created_row_missing');
  // A replay gets a new signature for what is left of the same window, never
  // a longer one; once the window closed the upload cannot start again.
  const remaining = Math.floor((row.uploadExpiresAtMs - now().getTime()) / 1000);
  if (row.status !== 'awaiting_upload' || remaining < 1) {
    throw new ConflictException({ code: 'files.upload_window_closed' });
  }
  const post = await storage.presignUpload({
    key: row.key,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    expiresInSeconds: remaining,
  });
  return {
    outcome,
    upload: {
      file: toFileRecord(row),
      upload: {
        method: 'POST',
        url: post.url,
        fields: { ...post.fields },
        expiresAt: new Date(row.uploadExpiresAtMs).toISOString(),
      },
    },
  };
}

/** A completed (or replayed) upload. */
export interface CompletedUpload {
  readonly outcome: IdempotentOutcome<string>;
  readonly file: FileRecord;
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
  if (!purpose.contentTypes.includes(body.contentType)) {
    throw new UnprocessableEntityException({ code: 'files.type_not_allowed' });
  }
  if (body.sizeBytes > purpose.maxBytes) {
    throw new UnprocessableEntityException({ code: 'files.too_large' });
  }
  const context = selfContext(caller);
  const outcome = await executeIdempotent(
    db,
    context,
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
    async (tx) => {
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
        route: input.idempotency.route,
      });
      return {
        result: { statusCode: 201, resourceType: 'core.file', resourceId: row.id },
        value: row.id,
      };
    },
  );
  const fileId = outcome.result.resourceId;
  if (fileId === null) throw new Error('files.create_result_invalid');
  const row = await withTransactionContext(db, context, (tx) => readFile(tx, HQ_TENANT_ID, fileId));
  if (row === undefined) throw new Error('files.created_row_missing');
  const remaining = Math.floor((row.uploadExpiresAtMs - now().getTime()) / 1000);
  if (row.status !== 'awaiting_upload' || remaining < 1) {
    throw new ConflictException({ code: 'files.upload_window_closed' });
  }
  const post = await storage.presignUpload({
    key: row.key,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    expiresInSeconds: remaining,
  });
  return {
    outcome,
    upload: {
      file: toFileRecord(row),
      upload: {
        method: 'POST',
        url: post.url,
        fields: { ...post.fields },
        expiresAt: new Date(row.uploadExpiresAtMs).toISOString(),
      },
    },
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

// ---------------------------------------------------------------------------
// What other modules may learn about files (Milestone 1 task 19)
// ---------------------------------------------------------------------------

/** What a module needs to know before it refers to a file (loose reference, D9). */
export interface FileFacts {
  readonly id: string;
  readonly purpose: FilePurpose;
  readonly status: FileRecord['status'];
  readonly uploadedBy: string;
}

/**
 * The facts of the named files of one tenant, as the caller's own context
 * lets them be seen (RLS): a file another tenant owns, or one the caller
 * cannot see, is simply missing. Its own transaction (D9: a module never
 * reads core.files in its own transaction); `available` and `rejected` are
 * final, so a fact read here stays true.
 */
export async function readFileFacts(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  fileIds: readonly string[],
): Promise<ReadonlyMap<string, FileFacts>> {
  if (fileIds.length === 0) return new Map();
  const ids = [...new Set(fileIds)];
  // The ids reach SQL as one array literal: only well-formed UUIDs (API-4).
  if (!ids.every((id) => UUID_PATTERN.test(id))) throw new NotFoundException();
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      id: string;
      purpose: FilePurpose;
      status: FileRecord['status'];
      uploaded_by: string;
    }>(
      sql`SELECT f.id::text AS id, f.purpose, f.status, f.uploaded_by::text AS uploaded_by
            FROM core.files f
           WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ANY (${`{${ids.join(',')}}`}::uuid[])`,
    );
    return new Map(
      result.rows.map((row) => [
        row.id,
        { id: row.id, purpose: row.purpose, status: row.status, uploadedBy: row.uploaded_by },
      ]),
    );
  });
}

// ---------------------------------------------------------------------------
// Checked content for another module (Milestone 1 task 32)
// ---------------------------------------------------------------------------

/** The checked bytes of an available file, read for another module. */
export interface AvailableFileContent {
  readonly id: string;
  readonly uploadedBy: string;
  /** SHA-256 of `bytes`, as the worker checked it. */
  readonly sha256: Uint8Array;
  readonly bytes: Uint8Array;
}

/** Why a file's content cannot be read (fixed codes, never the key or bytes). */
export type FileContentRefusal = 'files.not_found' | 'files.not_available' | 'files.too_large';

/** Thrown by readAvailableFileContent(); the caller maps it to its own problem. */
export class FileContentError extends Error {
  override readonly name = 'FileContentError';

  constructor(readonly code: FileContentRefusal) {
    super(code);
  }
}

/**
 * Reads the bytes of one `available` file of `purpose` in `tenantId` (clean
 * malware scan, pinned version; D11), at most `maxBytes`, for the module the
 * purpose belongs to. The row is read in a transaction of its own (D9) in the
 * caller's scope; a file of another tenant or purpose answers not found,
 * anything not yet checked or rejected answers not available (fail closed).
 * The bytes come from the pinned version and are hashed again against the
 * stored SHA-256, so what the caller parses is exactly what was scanned.
 */
export async function readAvailableFileContent(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly context: TransactionContext;
    readonly tenantId: string;
    readonly fileId: string;
    readonly purpose: FilePurpose;
    readonly maxBytes: number;
  },
): Promise<AvailableFileContent> {
  if (!UUID_PATTERN.test(input.fileId)) throw new FileContentError('files.not_found');
  // The tenant must be in the caller's server-side scope (TEN-01), as
  // fileContext() requires for the file routes; the read runs in it alone.
  if (!input.context.tenantIds.includes(input.tenantId)) {
    throw new FileContentError('files.not_found');
  }
  const context: TransactionContext = { ...input.context, tenantIds: [input.tenantId] };
  const row = await withTransactionContext(db, context, (tx) =>
    readFile(tx, input.tenantId, input.fileId),
  );
  if (row === undefined || row.purpose !== input.purpose) {
    throw new FileContentError('files.not_found');
  }
  if (row.status !== 'available' || row.scanStatus !== 'clean' || row.versionId === null) {
    throw new FileContentError('files.not_available');
  }
  if (row.sizeBytes > input.maxBytes) throw new FileContentError('files.too_large');
  const chunks: Uint8Array[] = [];
  let read = 0;
  const hash = createHash('sha256');
  for await (const chunk of storage.read(row.key, row.versionId)) {
    read += chunk.length;
    // Never hold more than was declared and allowed, whatever the version holds.
    if (read > row.sizeBytes || read > input.maxBytes) {
      throw new FileContentError('files.not_available');
    }
    hash.update(chunk);
    chunks.push(chunk);
  }
  const digest = hash.digest();
  if (read !== row.sizeBytes || !timingSafeEqual(digest, Buffer.from(row.sha256))) {
    throw new FileContentError('files.not_available');
  }
  const bytes = new Uint8Array(read);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { id: row.id, uploadedBy: row.uploadedBy, sha256: digest, bytes };
}
