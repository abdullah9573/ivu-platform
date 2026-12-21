import { createHash, timingSafeEqual } from 'node:crypto';
import type { FileContentType } from '@ivu/contracts';
import type { MalwareScanner } from '../../scanning/domain/malware-scanner.js';
import type { ObjectStorage } from '../../storage/domain/object-storage.js';
import { matchesDeclaredType, SNIFF_BYTES } from './content-sniffing.js';

// The checks of an uploaded object (Milestone 1 task 6), in this order:
//
// 1. the object exists and its current version is pinned (S3 versioning):
//    every later step and every download use that version only, so a second
//    upload to the same key while the presigned POST is still valid can
//    never replace what was checked;
// 2. its size is the declared size;
// 3. its SHA-256 is the declared hash (the bytes are the upload the client
//    described, not something else);
// 4. the malware scanner calls that version clean; infected or a scan error
//    rejects the file (fail closed), an unfinished scan waits;
// 5. its first bytes are the signature of the declared type.
//
// It reads storage and the scanner only; the caller records the outcome.

/** The declared facts of a file that the checks compare against. */
export interface DeclaredFile {
  readonly key: string;
  readonly sizeBytes: number;
  readonly sha256: Uint8Array;
  readonly contentType: FileContentType;
}

/** Why a file is rejected (core.files.rejection_reason). */
export type RejectionReason =
  | 'object_missing'
  | 'size_mismatch'
  | 'checksum_mismatch'
  | 'infected'
  | 'scan_failed'
  | 'type_mismatch';

/** What the checks found. */
export type VerificationOutcome =
  | { readonly kind: 'available'; readonly versionId: string }
  | {
      readonly kind: 'rejected';
      readonly reason: RejectionReason;
      /** The scan result to record: pending when the scan never ran. */
      readonly scanStatus: 'pending' | 'clean' | 'infected' | 'error';
      readonly versionId: string | undefined;
    }
  | { readonly kind: 'scan_pending' };

/** Thrown when the bucket gives no version id: a misconfiguration, never accepted. */
export class BucketNotVersionedError extends Error {
  override readonly name = 'BucketNotVersionedError';

  constructor() {
    super('files.bucket_not_versioned');
  }
}

function rejected(
  reason: RejectionReason,
  versionId: string | undefined,
  scanStatus: 'pending' | 'clean' | 'infected' | 'error' = 'pending',
): VerificationOutcome {
  return { kind: 'rejected', reason, scanStatus, versionId };
}

/** Runs the checks on the stored object of a declared file. */
export async function verifyStoredObject(
  dependencies: { readonly storage: ObjectStorage; readonly scanner: MalwareScanner },
  file: DeclaredFile,
): Promise<VerificationOutcome> {
  const head = await dependencies.storage.head(file.key);
  if (head === undefined) return rejected('object_missing', undefined);
  // S3 answers the literal version id "null" for an object written while
  // versioning was off or suspended: such a version can be overwritten in
  // place, so pinning it protects nothing (security review round 2).
  if (head.versionId === undefined || head.versionId === 'null') {
    throw new BucketNotVersionedError();
  }
  const versionId = head.versionId;
  if (head.sizeBytes !== file.sizeBytes) return rejected('size_mismatch', versionId);

  const hash = createHash('sha256');
  const start = new Uint8Array(SNIFF_BYTES);
  let read = 0;
  for await (const chunk of dependencies.storage.read(file.key, versionId)) {
    if (read < SNIFF_BYTES) start.set(chunk.subarray(0, SNIFF_BYTES - read), read);
    read += chunk.length;
    // Never hash more than was declared, whatever the version holds.
    if (read > file.sizeBytes) return rejected('size_mismatch', versionId);
    hash.update(chunk);
  }
  if (read !== file.sizeBytes) return rejected('size_mismatch', versionId);
  const digest = hash.digest();
  if (file.sha256.length !== digest.length || !timingSafeEqual(digest, file.sha256)) {
    return rejected('checksum_mismatch', versionId);
  }

  const verdict = await dependencies.scanner.scan({ key: file.key, versionId });
  switch (verdict.status) {
    case 'pending':
      return { kind: 'scan_pending' };
    case 'infected':
      return rejected('infected', versionId, 'infected');
    case 'error':
      return rejected('scan_failed', versionId, 'error');
    case 'clean':
      break;
  }

  if (!matchesDeclaredType(start.subarray(0, Math.min(read, SNIFF_BYTES)), file.contentType)) {
    return rejected('type_mismatch', versionId, 'clean');
  }
  return { kind: 'available', versionId };
}
