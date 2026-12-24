import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { CreateFileUploadRequest, FileRecord, FileUpload } from '@ivu/contracts';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type GlobalScopeGrant,
  type IdempotentOutcome,
  type IdempotentResult,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { filePurpose, type FilePurposeDefinition } from '../domain/file-purposes.js';
import { readFile, toFileRecord, type FileRow } from '../infrastructure/file-store.js';

// What the tenant file routes (file-uploads.ts) and the self routes
// (self-file-uploads.ts) share (Milestone 1 tasks 6 and 19): the window
// constants, the audit event, the upload content checks and the presigned
// POST made after the upload's transaction. The tenant routes' caller, scope
// and generated-purpose rule live here too, for file-uploads.ts and
// reviewer-reads.ts; the self routes keep their own caller and scope.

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
export function isGenerated(row: FileRow): boolean {
  return filePurpose(row.purpose).generated === true;
}

/** The transaction context of a file route: the path's tenant only. */
export function fileContext(caller: FileCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule
  // even if a route were wired without it.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/** Writes the audit event of one file action, on the file's tenant. */
export function audit(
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

/** A completed (or replayed) upload. */
export interface CompletedUpload {
  readonly outcome: IdempotentOutcome<string>;
  readonly file: FileRecord;
}

/** What an upload's idempotent transaction stores and returns: the file id. */
export interface UploadStep {
  readonly result: IdempotentResult;
  readonly value: string;
}

/** Refuses a content type or size the purpose does not allow (422). */
export function checkUploadContent(
  purpose: FilePurposeDefinition,
  body: Pick<CreateFileUploadRequest, 'contentType' | 'sizeBytes'>,
): void {
  if (!purpose.contentTypes.includes(body.contentType)) {
    throw new UnprocessableEntityException({ code: 'files.type_not_allowed' });
  }
  if (body.sizeBytes > purpose.maxBytes) {
    throw new UnprocessableEntityException({ code: 'files.too_large' });
  }
}

/**
 * After the upload's transaction: rereads the row in its own transaction and
 * makes the presigned POST for what is left of its upload window.
 */
export async function presignCreatedUpload(
  db: Database,
  storage: ObjectStorage,
  input: {
    readonly context: TransactionContext;
    readonly tenantId: string;
    readonly outcome: IdempotentOutcome<string>;
    readonly now: () => Date;
  },
): Promise<CreatedUpload> {
  const { context, tenantId, outcome, now } = input;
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
