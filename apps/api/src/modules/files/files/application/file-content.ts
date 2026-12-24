import { createHash, timingSafeEqual } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { FilePurpose, FileRecord } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { readFile } from '../infrastructure/file-store.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
