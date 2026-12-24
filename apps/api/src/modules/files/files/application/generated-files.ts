import { createHash } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import type { FileContentType, FilePurpose } from '@ivu/contracts';
import {
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  writeOutboxEvent,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import type { ObjectWriter } from '../../storage/domain/object-storage.js';
import { filePurpose } from '../domain/file-purposes.js';
import { insertFile, markUploaded } from '../infrastructure/file-store.js';

// Files the server generates itself (Milestone 1 task 58: enrolment
// letters, CMS-SIS-06). A generated purpose is never uploaded through a
// route; the server writes the row, puts the bytes at the key the database
// built, and marks the upload done, exactly where a client upload would.
// From there the worker's `files.verify-upload` job checks the object like
// any other (size, SHA-256, malware scan, magic bytes) and only then makes
// it `available`, so a generated document is served under the same rules
// (clean scan, pinned version, short-lived link) as an uploaded one.
//
// Three steps: the row (core only), the object (S3, outside any
// transaction), the upload mark with the worker's event (core only). A
// failure inside these steps leaves at most a row awaiting its upload,
// which expires like an abandoned client upload. A generated file is never
// served through the generic file routes (readRow(), issueDownload(),
// completeUpload() answer 404 for a generated purpose): only its module
// serves it, under its own rules.

/** How long the server has to put the object (the database caps it at 15 minutes). */
const GENERATED_UPLOAD_WINDOW_SECONDS = 5 * 60;

/** What a generated file needs; every value comes from the server. */
export interface GeneratedFileInput {
  /** The signed-in person whose action generates it (the file's uploader). */
  readonly personId: string;
  /** The tenant the file is stored on; must be in the person's scope. */
  readonly tenantId: string;
  readonly purpose: FilePurpose;
  readonly contentType: FileContentType;
  readonly bytes: Uint8Array;
  /** Whose document it is (the student of an enrolment letter). */
  readonly ownerPersonId: string;
  /** The route pattern, for the audit events. */
  readonly route: string;
}

function audit(
  tx: ContextTransaction,
  input: GeneratedFileInput,
  action: string,
  fileId: string,
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: 'core.file', id: fileId, tenantId: input.tenantId },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * Stores bytes the server generated for a generated purpose and starts the
 * worker's checks; returns the file id. The file is `uploaded` until the
 * worker makes it `available` (or rejects it).
 */
export async function storeGeneratedFile(
  db: Database,
  writer: ObjectWriter,
  input: GeneratedFileInput,
): Promise<string> {
  const purpose = filePurpose(input.purpose);
  if (purpose.generated !== true || !purpose.contentTypes.includes(input.contentType)) {
    throw new UnprocessableEntityException({ code: 'files.purpose_not_allowed' });
  }
  if (input.bytes.byteLength < 1 || input.bytes.byteLength > purpose.maxBytes) {
    throw new UnprocessableEntityException({ code: 'files.too_large' });
  }
  const digest = createHash('sha256').update(input.bytes).digest();
  const context = { tenantIds: [input.tenantId], personId: input.personId, scopeAll: false };
  const row = await withTransactionContext(db, context, async (tx) => {
    const inserted = await insertFile(tx, {
      tenantId: input.tenantId,
      purpose: input.purpose,
      module: purpose.module,
      classification: purpose.classification,
      retentionCategory: purpose.retentionCategory,
      contentType: input.contentType,
      sizeBytes: input.bytes.byteLength,
      sha256Hex: digest.toString('hex'),
      uploadedBy: input.personId,
      ownerPersonId: input.ownerPersonId,
      uploadWindowSeconds: GENERATED_UPLOAD_WINDOW_SECONDS,
    });
    await audit(tx, input, 'core.file.generated', inserted.id);
    return inserted;
  });
  await writer.put({
    key: row.key,
    bytes: input.bytes,
    contentType: input.contentType,
    sha256Base64: digest.toString('base64'),
  });
  await withTransactionContext(db, context, async (tx) => {
    if (!(await markUploaded(tx, input.tenantId, row.id))) {
      throw new UnprocessableEntityException({ code: 'files.upload_already_completed' });
    }
    await writeOutboxEvent(tx, {
      tenantId: input.tenantId,
      actor: { type: 'person', id: input.personId },
      eventType: 'core.file.uploaded',
      aggregateType: 'core.file',
      aggregateId: row.id,
      payload: { file_id: row.id },
    });
    await audit(tx, input, 'core.file.uploaded', row.id);
  });
  return row.id;
}
