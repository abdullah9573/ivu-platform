import { CreateFileUploadRequestSchema, MAX_FILE_SIZE_BYTES } from '../index.js';

// The file contracts (Milestone 1 task 6; threat model API-1, API-4): the
// client declares only the purpose, type, size and hash; it can never name
// the S3 bucket or key, a status, a classification or a retention category.

const SHA256 = 'a'.repeat(64);
const ID = '019b2a00-0000-7000-8000-000000000001';
const valid = {
  purpose: 'franchise.due_diligence',
  contentType: 'application/pdf',
  sizeBytes: 1024,
  sha256: SHA256,
};

describe('file contracts (Milestone 1 task 6)', () => {
  it('accepts an upload request with the declared fields only', () => {
    expect(CreateFileUploadRequestSchema.safeParse(valid).success).toBe(true);
  });

  it('refuses a body that tries to choose the bucket, key, status or class (API-1)', () => {
    for (const extra of [
      { key: `tenants/${ID}/files/${ID}` },
      { s3Key: 'anything' },
      { bucket: 'another-bucket' },
      { tenantId: ID },
      { status: 'available' },
      { scanStatus: 'clean' },
      { classification: 'public' },
      { retentionCategory: 'forever' },
      { fileName: 'report.pdf' },
    ]) {
      expect(CreateFileUploadRequestSchema.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
  });

  it('refuses an unknown type, a bad hash and sizes outside the limits', () => {
    for (const change of [
      { contentType: 'text/html' },
      { contentType: 'image/svg+xml' },
      { purpose: 'core.anything' },
      { sha256: 'A'.repeat(64) },
      { sha256: 'a'.repeat(63) },
      { sizeBytes: 0 },
      { sizeBytes: MAX_FILE_SIZE_BYTES + 1 },
      { sizeBytes: 1.5 },
    ]) {
      expect(CreateFileUploadRequestSchema.safeParse({ ...valid, ...change }).success).toBe(false);
    }
  });
});
