import type { FileClassification } from './file-purposes.js';

// The S3 object key of a file (Milestone 1 task 6; database design D11:
// per-tenant prefixes; threat model "Sensitive" row: sensitive objects use
// their own prefix and KMS key). The database computes the same key as the
// generated column core.files.s3_key, which is the authority; this function
// lets code and tests name it without a query. A test compares the two.

/** The key of a file: always built here, never taken from a request. */
export function fileObjectKey(input: {
  readonly tenantId: string;
  readonly fileId: string;
  readonly classification: FileClassification;
}): string {
  const prefix = input.classification === 'sensitive' ? 'sensitive' : 'tenants';
  return `${prefix}/${input.tenantId}/files/${input.fileId}`;
}

/** The download name of a file: its id and the stored type's extension, never a user's text. */
export function downloadFileName(fileId: string, contentType: string): string {
  const extension =
    contentType === 'application/pdf'
      ? 'pdf'
      : contentType === 'image/png'
        ? 'png'
        : contentType === 'image/jpeg'
          ? 'jpg'
          : contentType === 'text/csv'
            ? 'csv'
            : 'bin';
  return `file-${fileId}.${extension}`;
}
