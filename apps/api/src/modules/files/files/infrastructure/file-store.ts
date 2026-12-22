import type { FileContentType, FilePurpose, FileRecord } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import type { FileClassification } from '../domain/file-purposes.js';
import type { RejectionReason } from '../domain/verify-object.js';

// Reads and writes of core.files (Milestone 1 task 6). Every statement runs
// in a transaction whose tenant scope the caller set (RLS, D3) and names
// the tenant as well, so a row of another tenant is never touched even
// when the scope holds several tenants. Times are read as epoch
// milliseconds, so the result does not depend on how the driver parses
// timestamptz. The status steps are enforced by core.check_file_change();
// each write here also names the step it expects, so a repeated or late
// call changes nothing.

/** A file row as the module uses it. */
export interface FileRow {
  readonly tenantId: string;
  readonly id: string;
  readonly purpose: FilePurpose;
  readonly module: string;
  readonly key: string;
  readonly versionId: string | null;
  readonly sha256: Uint8Array;
  readonly sizeBytes: number;
  readonly contentType: FileContentType;
  readonly classification: FileClassification;
  readonly retentionCategory: string;
  readonly status: FileRecord['status'];
  readonly scanStatus: FileRecord['scanStatus'];
  readonly rejectionReason: RejectionReason | null;
  readonly uploadedBy: string;
  readonly createdAtMs: number;
  readonly uploadExpiresAtMs: number;
  readonly uploadedAtMs: number | null;
  readonly scannedAtMs: number | null;
}

interface RawFileRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  purpose: FilePurpose;
  module: string;
  s3_key: string;
  s3_version_id: string | null;
  sha256: Buffer;
  size_bytes: string;
  content_type: FileContentType;
  classification: FileClassification;
  retention_category: string;
  status: FileRecord['status'];
  scan_status: FileRecord['scanStatus'];
  rejection_reason: RejectionReason | null;
  uploaded_by: string;
  created_at_ms: number;
  upload_expires_at_ms: number;
  uploaded_at_ms: number | null;
  scanned_at_ms: number | null;
}

const FILE_COLUMNS = sql`f.tenant_id::text, f.id::text, f.purpose, f.module, f.s3_key,
  f.s3_version_id, f.sha256, f.size_bytes::text, f.content_type, f.classification,
  f.retention_category, f.status, f.scan_status, f.rejection_reason, f.uploaded_by::text,
  (extract(epoch FROM f.created_at) * 1000)::float8 AS created_at_ms,
  (extract(epoch FROM f.upload_expires_at) * 1000)::float8 AS upload_expires_at_ms,
  (extract(epoch FROM f.uploaded_at) * 1000)::float8 AS uploaded_at_ms,
  (extract(epoch FROM f.scanned_at) * 1000)::float8 AS scanned_at_ms`;

function toFileRow(row: RawFileRow): FileRow {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    purpose: row.purpose,
    module: row.module,
    key: row.s3_key,
    versionId: row.s3_version_id,
    sha256: new Uint8Array(row.sha256),
    sizeBytes: Number(row.size_bytes),
    contentType: row.content_type,
    classification: row.classification,
    retentionCategory: row.retention_category,
    status: row.status,
    scanStatus: row.scan_status,
    rejectionReason: row.rejection_reason,
    uploadedBy: row.uploaded_by,
    createdAtMs: row.created_at_ms,
    uploadExpiresAtMs: row.upload_expires_at_ms,
    uploadedAtMs: row.uploaded_at_ms,
    scannedAtMs: row.scanned_at_ms,
  };
}

/** The new file's declared facts, all decided on the server but size, type and hash. */
export interface NewFile {
  readonly tenantId: string;
  readonly purpose: FilePurpose;
  readonly module: string;
  readonly classification: FileClassification;
  readonly retentionCategory: string;
  readonly contentType: FileContentType;
  readonly sizeBytes: number;
  readonly sha256Hex: string;
  readonly uploadedBy: string;
  /** Whose document it is, for a person's own upload (self purposes, task 19). */
  readonly ownerPersonId?: string;
  /** How long the presigned upload works (the database caps it at 15 minutes). */
  readonly uploadWindowSeconds: number;
}

/** Inserts a file awaiting its upload; the database builds its key. */
export async function insertFile(tx: ContextTransaction, file: NewFile): Promise<FileRow> {
  const result = await tx.execute<RawFileRow>(
    sql`WITH f AS (
          INSERT INTO core.files (tenant_id, purpose, module, owner_person_id, sha256, size_bytes,
                                  content_type, classification, retention_category, uploaded_by,
                                  upload_expires_at)
          VALUES (${file.tenantId}::uuid, ${file.purpose}, ${file.module},
                  ${file.ownerPersonId ?? null}::uuid, decode(${file.sha256Hex}, 'hex'),
                  ${file.sizeBytes}, ${file.contentType}, ${file.classification},
                  ${file.retentionCategory}, ${file.uploadedBy}::uuid,
                  now() + make_interval(secs => ${file.uploadWindowSeconds}))
          RETURNING *)
        SELECT ${FILE_COLUMNS} FROM f`,
  );
  return toFileRow(result.rows[0]!);
}

/** One file of `tenantId`, or undefined when it is not visible there. */
export async function readFile(
  tx: ContextTransaction,
  tenantId: string,
  fileId: string,
): Promise<FileRow | undefined> {
  const result = await tx.execute<RawFileRow>(
    sql`SELECT ${FILE_COLUMNS} FROM core.files f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${fileId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toFileRow(row);
}

/**
 * A file by id alone, as the transaction's RLS scope lets it be seen: the
 * worker's job transaction is scoped to the job's tenant only.
 */
export async function readVisibleFile(
  tx: ContextTransaction,
  fileId: string,
): Promise<FileRow | undefined> {
  const result = await tx.execute<RawFileRow>(
    sql`SELECT ${FILE_COLUMNS} FROM core.files f WHERE f.id = ${fileId}::uuid`,
  );
  if (result.rows.length !== 1) return undefined;
  return toFileRow(result.rows[0]!);
}

/** Marks the upload done; false when the file was not awaiting its upload. */
export async function markUploaded(
  tx: ContextTransaction,
  tenantId: string,
  fileId: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE core.files
           SET status = 'uploaded', uploaded_at = now(), row_version = row_version + 1,
               updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${fileId}::uuid
           AND status = 'awaiting_upload'
     RETURNING id::text AS id`,
  );
  return result.rows.length === 1;
}

/** The final step of a file's checks. */
export type FileVerdict =
  | { readonly kind: 'available'; readonly versionId: string }
  | {
      readonly kind: 'rejected';
      readonly reason: RejectionReason;
      readonly scanStatus: 'pending' | 'clean' | 'infected' | 'error';
      readonly versionId: string | undefined;
    };

/** Records the checks' result; false when the file was not waiting for it. */
export async function recordVerdict(
  tx: ContextTransaction,
  tenantId: string,
  fileId: string,
  verdict: FileVerdict,
): Promise<boolean> {
  const values =
    verdict.kind === 'available'
      ? sql`status = 'available', scan_status = 'clean', rejection_reason = NULL,
            s3_version_id = ${verdict.versionId}, scanned_at = now()`
      : sql`status = 'rejected', scan_status = ${verdict.scanStatus},
            rejection_reason = ${verdict.reason}, s3_version_id = ${verdict.versionId ?? null},
            scanned_at = ${verdict.scanStatus === 'pending' ? null : sql`now()`}`;
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE core.files
           SET ${values}, row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${fileId}::uuid AND status = 'uploaded'
     RETURNING id::text AS id`,
  );
  return result.rows.length === 1;
}

/** The file as the API shows it: never the bucket, the key or the version. */
export function toFileRecord(row: FileRow): FileRecord {
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    id: row.id,
    tenantId: row.tenantId,
    purpose: row.purpose,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: Buffer.from(row.sha256).toString('hex'),
    classification: row.classification,
    retentionCategory: row.retentionCategory,
    status: row.status,
    scanStatus: row.scanStatus,
    rejectionReason: row.rejectionReason,
    uploadedBy: row.uploadedBy,
    createdAt: iso(row.createdAtMs),
    uploadExpiresAt: iso(row.uploadExpiresAtMs),
    uploadedAt: row.uploadedAtMs === null ? null : iso(row.uploadedAtMs),
    scannedAt: row.scannedAtMs === null ? null : iso(row.scannedAtMs),
  };
}
