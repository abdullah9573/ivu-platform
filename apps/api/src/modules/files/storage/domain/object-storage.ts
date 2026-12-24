// The object storage port of uploaded files (Milestone 1 task 6; AGENTS.md
// section 4: every outside company sits behind one interface with a fake
// provider). Amazon S3 in AWS, the local AWS emulator (Floci) in
// development, an in-memory fake in unit tests. The caller always passes a
// key it built itself (fileObjectKey); the bucket is fixed by the adapter's
// configuration, never by a request.

/** A presigned POST upload: the signed policy fixes key, type and exact length. */
export interface PresignedPost {
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/** A presigned GET of one object version. */
export interface PresignedGet {
  readonly url: string;
  readonly expiresAt: Date;
}

/** What HEAD tells about the current version of an object. */
export interface ObjectHead {
  readonly sizeBytes: number;
  /** The version id; undefined only if the bucket is not versioned (refused). */
  readonly versionId: string | undefined;
}

/** Stores and serves file objects. */
export interface ObjectStorage {
  /** A presigned POST for exactly `sizeBytes` bytes of `contentType` at `key`. */
  presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<PresignedPost>;
  /**
   * A presigned GET of one version, served as an attachment named
   * `fileName` with the stored type and no caching.
   */
  presignDownload(input: {
    readonly key: string;
    readonly versionId: string;
    readonly contentType: string;
    readonly fileName: string;
    readonly expiresInSeconds: number;
  }): Promise<PresignedGet>;
  /** The current version of `key`, or undefined when no object exists. */
  head(key: string): Promise<ObjectHead | undefined>;
  /** The bytes of one version, as a stream of chunks. */
  read(key: string, versionId: string): AsyncIterable<Uint8Array>;
}

/**
 * Writes an object the server generated itself (Milestone 1 task 58): only
 * storeGeneratedFile() uses it, for a generated purpose, at the key it built
 * from the file row. A port of its own, so the upload path keeps its
 * presigned-only interface.
 */
export interface ObjectWriter {
  /**
   * Puts `bytes` at `key` with `contentType`; the store checks them against
   * `sha256` (base64) and keeps a new version, which the worker then pins.
   */
  put(input: {
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly sha256Base64: string;
  }): Promise<void>;
}

/** Fixed error codes of the storage adapters; messages never echo a key or bytes. */
export type ObjectStorageErrorCode = 'storage.unavailable' | 'storage.not_found';

/** A storage call that failed. */
export class ObjectStorageError extends Error {
  override readonly name = 'ObjectStorageError';

  constructor(readonly code: ObjectStorageErrorCode) {
    super(code);
  }
}
