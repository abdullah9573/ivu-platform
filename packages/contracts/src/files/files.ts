import * as z from 'zod';

// The file API (Milestone 1 task 6; data model 2.2 `files`; database design
// D11; threat model data classes). A client asks for an upload, sends the
// bytes straight to S3 with the short-lived presigned POST it gets back,
// says when it is done, and may download the file only once the server has
// checked its size, SHA-256, real type and malware scan. Request schemas
// are strict: the client never names the S3 bucket or key, a status, a
// classification or a retention category (threat model API-1, API-4); the
// purpose decides those on the server.

const UUID = z.uuid();

/**
 * What a file is for. Each purpose fixes, on the server, the owning module,
 * the classification, the retention category, the allowed types and the
 * size limit (modules/files/files/domain/file-purposes.ts in the API).
 */
export const FilePurposeSchema = z.enum([
  'franchise.due_diligence',
  'franchise.agreement',
  'admissions.evidence',
  'franchise.application',
  'franchise.onboarding_evidence',
  'franchise.staff_check',
  'franchise.teach_out_plan',
  'franchise.teach_out_funding',
  'admissions.identity_document',
  'finance.provider_statement',
  // Evidence that a renewal remediation item was put right (FMS-10, task 50).
  'franchise.remediation_evidence',
  // An enrolment letter the server generates on approval (Milestone 1 task
  // 58, CMS-SIS-06); never uploaded through a route.
  'sis.enrolment_letter',
]);

/**
 * Purposes a person uploads for themself, without any tenant role, through
 * `POST /v1/me/files` (Milestone 1 task 19): a franchise applicant's
 * documents (FMS-05).
 */
export const SelfFilePurposeSchema = z.enum([
  'franchise.application',
  // An applicant's academic evidence and identity document (Milestone 1
  // task 24; milestone Decisions 51).
  'admissions.evidence',
  'admissions.identity_document',
]);

/** The types an upload may declare; the server checks the real bytes against it. */
export const FileContentTypeSchema = z.enum([
  'application/pdf',
  'image/png',
  'image/jpeg',
  // Plain CSV text: provider statements only (Milestone 1 task 32).
  'text/csv',
]);

/** The largest size any purpose allows (100 MiB); each purpose has its own, lower limit. */
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

/** Body of POST /v1/tenants/{tenantId}/files (with an `Idempotency-Key` header). */
export const CreateFileUploadRequestSchema = z.strictObject({
  purpose: FilePurposeSchema,
  contentType: FileContentTypeSchema,
  /** The exact size of the bytes to upload; S3 refuses any other length. */
  sizeBytes: z.number().int().min(1).max(MAX_FILE_SIZE_BYTES),
  /** SHA-256 of the bytes, lower-case hex; the server checks the stored object against it. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Body of POST /v1/me/files (with an `Idempotency-Key` header): the caller's own document. */
export const CreateSelfFileUploadRequestSchema = z.strictObject({
  purpose: SelfFilePurposeSchema,
  contentType: FileContentTypeSchema,
  sizeBytes: z.number().int().min(1).max(MAX_FILE_SIZE_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Path of one of the caller's own files. */
export const SelfFileParamsSchema = z.strictObject({ fileId: UUID });

/** Path of the tenant's file collection. */
export const FileTenantParamsSchema = z.strictObject({ tenantId: UUID });

/** Path of one file. */
export const FileParamsSchema = z.strictObject({ tenantId: UUID, fileId: UUID });

/** Where a file is in its checks; only `available` files can be downloaded. */
export const FileStatusSchema = z.enum(['awaiting_upload', 'uploaded', 'available', 'rejected']);

/** The malware scan result; `pending` and `error` are never downloadable. */
export const FileScanStatusSchema = z.enum(['pending', 'clean', 'infected', 'error']);

/** Why a file was rejected. */
export const FileRejectionReasonSchema = z.enum([
  'object_missing',
  'size_mismatch',
  'checksum_mismatch',
  'infected',
  'scan_failed',
  'type_mismatch',
]);

/** A file record: metadata only, never the bytes, the bucket or the key. */
export const FileSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  purpose: FilePurposeSchema,
  contentType: FileContentTypeSchema,
  sizeBytes: z.number().int(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  classification: z.enum(['public', 'internal', 'confidential', 'sensitive']),
  retentionCategory: z.string(),
  status: FileStatusSchema,
  scanStatus: FileScanStatusSchema,
  rejectionReason: FileRejectionReasonSchema.nullable(),
  uploadedBy: UUID,
  createdAt: z.iso.datetime(),
  uploadExpiresAt: z.iso.datetime(),
  uploadedAt: z.iso.datetime().nullable(),
  scannedAt: z.iso.datetime().nullable(),
});

/**
 * A presigned S3 POST: send a `multipart/form-data` POST to `url` with every
 * field of `fields` and then the bytes as the last field, `file`. The
 * signed policy fixes the bucket, the key, the content type and the exact
 * length; it stops working at `expiresAt`.
 */
export const PresignedUploadSchema = z.strictObject({
  method: z.literal('POST'),
  url: z.url(),
  fields: z.record(z.string(), z.string()),
  expiresAt: z.iso.datetime(),
});

/** Response of POST /v1/tenants/{tenantId}/files. */
export const FileUploadSchema = z.strictObject({
  file: FileSchema,
  upload: PresignedUploadSchema,
});

/**
 * Response of GET /v1/tenants/{tenantId}/files/{fileId}/download: a
 * presigned S3 GET of the checked object version, served as an attachment
 * with the stored type; it stops working at `expiresAt`.
 */
export const FileDownloadSchema = z.strictObject({
  url: z.url(),
  expiresAt: z.iso.datetime(),
});

/** Body of POST /v1/tenants/{tenantId}/files. */
export type CreateFileUploadRequest = z.infer<typeof CreateFileUploadRequestSchema>;
/** Body of POST /v1/me/files. */
export type CreateSelfFileUploadRequest = z.infer<typeof CreateSelfFileUploadRequestSchema>;
/** A purpose a person uploads for themself. */
export type SelfFilePurpose = z.infer<typeof SelfFilePurposeSchema>;
/** A file record. */
export type FileRecord = z.infer<typeof FileSchema>;
/** A presigned S3 POST. */
export type PresignedUpload = z.infer<typeof PresignedUploadSchema>;
/** Response of POST /v1/tenants/{tenantId}/files. */
export type FileUpload = z.infer<typeof FileUploadSchema>;
/** Response of the download route. */
export type FileDownload = z.infer<typeof FileDownloadSchema>;
/** What a file is for. */
export type FilePurpose = z.infer<typeof FilePurposeSchema>;
/** A declared file type. */
export type FileContentType = z.infer<typeof FileContentTypeSchema>;
