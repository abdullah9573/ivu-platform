import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  ObjectStorageError,
  type ObjectHead,
  type ObjectStorage,
  type ObjectWriter,
  type PresignedGet,
  type PresignedPost,
} from '../domain/object-storage.js';

// The S3 adapter of the object storage port (Milestone 1 task 6). Uploads
// are presigned POSTs whose policy fixes the bucket, the exact key, the
// content type and the exact length (`content-length-range` with the
// declared size at both ends), so a client can neither choose where the
// bytes go nor send more of them. Downloads are presigned GETs of the
// pinned version with `response-content-disposition: attachment`, the
// stored type and `no-store`. Presigning is a local signature: it makes no
// S3 call, and the API does it after the request's transaction.
//
// TODO(M1-12): deliver `X-Content-Type-Options: nosniff` on downloads through
// the CloudFront response-headers policy of the edge work, before production
// and before any route serves a file to someone other than its uploader
// (tasks 19, 20, 24); S3 cannot add it to a presigned GET. Never serve the
// bucket from a custom domain under the IVU app domain without it (owner
// decision 2026-12-21, PR #42). The attachment disposition
// already stops a browser from rendering the object.
//
// TODO(M1-9): the files bucket in AWS (task 9 infrastructure; this code
// relies on all of it): versioning on; GuardDuty Malware Protection with
// tagging on; a bucket policy that lets only GuardDuty's role call
// s3:PutObjectTagging and s3:PutObjectVersionTagging; lifecycle rules that
// expire rejected objects and noncurrent versions; CORS for the exact web
// origin with named headers only; default SSE-KMS.
// TODO(M1-10): the task roles: the API may s3:PutObject only under
// tenants/* (sensitive/* only once a sensitive purpose exists) and
// s3:GetObjectVersion; the worker gets s3:GetObject, s3:GetObjectVersion
// and s3:GetObjectVersionTagging, never a tagging write.

/** Credentials for the local AWS emulator only; AWS uses the task role. */
const EMULATOR_CREDENTIALS = { accessKeyId: 'test', secretAccessKey: 'test' } as const;

/**
 * Bounded S3 calls, like the SES, SNS and SQS clients (review SF-4): a
 * stalled call fails, so the job is retried and alerts instead of hanging.
 * Bodies of up to 20 MiB are streamed, so a request may take up to 30 s.
 */
const S3_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  requestTimeout: 30_000,
  throwOnRequestTimeout: true,
} as const;

/** Settings of the S3 adapter. */
export interface S3ObjectStorageOptions {
  readonly bucket: string;
  readonly region: string;
  /** Only for the local AWS emulator (refused in production by the config). */
  readonly endpoint?: string;
  /** For tests: a prepared client. */
  readonly client?: S3Client;
}

/** Builds the S3 client of the file storage. */
export function createFilesS3Client(
  options: Omit<S3ObjectStorageOptions, 'bucket' | 'client'>,
): S3Client {
  const config: S3ClientConfig = {
    region: options.region,
    requestHandler: S3_REQUEST_HANDLER,
    maxAttempts: 3,
    ...(options.endpoint === undefined
      ? {}
      : // The emulator serves one host for every bucket: path-style URLs.
        { endpoint: options.endpoint, forcePathStyle: true, credentials: EMULATOR_CREDENTIALS }),
  };
  return new S3Client(config);
}

/** Object storage on S3 (or the local emulator). */
export class S3ObjectStorage implements ObjectStorage, ObjectWriter {
  readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: S3ObjectStorageOptions) {
    this.bucket = options.bucket;
    this.client = options.client ?? createFilesS3Client(options);
  }

  async presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<PresignedPost> {
    const expiresAt = new Date(Date.now() + input.expiresInSeconds * 1000);
    const post = await createPresignedPost(this.client, {
      Bucket: this.bucket,
      Key: input.key,
      Conditions: [
        ['content-length-range', input.sizeBytes, input.sizeBytes],
        ['eq', '$Content-Type', input.contentType],
      ],
      Fields: { 'Content-Type': input.contentType },
      Expires: input.expiresInSeconds,
    });
    return { url: post.url, fields: { ...post.fields }, expiresAt };
  }

  async presignDownload(input: {
    readonly key: string;
    readonly versionId: string;
    readonly contentType: string;
    readonly fileName: string;
    readonly expiresInSeconds: number;
  }): Promise<PresignedGet> {
    const expiresAt = new Date(Date.now() + input.expiresInSeconds * 1000);
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        VersionId: input.versionId,
        // The name is the file id and an extension (downloadFileName), so
        // no quoting or encoding problem can arise.
        ResponseContentDisposition: `attachment; filename="${input.fileName}"`,
        ResponseContentType: input.contentType,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: input.expiresInSeconds },
    );
    return { url, expiresAt };
  }

  async put(input: {
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly sha256Base64: string;
  }): Promise<void> {
    // S3 refuses the body unless it matches the checksum, so what is stored
    // is exactly what the file row records (task 58).
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          Body: input.bytes,
          ContentType: input.contentType,
          ContentLength: input.bytes.byteLength,
          ChecksumSHA256: input.sha256Base64,
        }),
      );
    } catch {
      throw new ObjectStorageError('storage.unavailable');
    }
  }

  async head(key: string): Promise<ObjectHead | undefined> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { sizeBytes: Number(head.ContentLength ?? -1), versionId: head.VersionId };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw new ObjectStorageError('storage.unavailable');
    }
  }

  async *read(key: string, versionId: string): AsyncIterable<Uint8Array> {
    let body: AsyncIterable<Uint8Array>;
    try {
      const object = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, VersionId: versionId }),
      );
      body = object.Body as AsyncIterable<Uint8Array>;
    } catch (error) {
      throw new ObjectStorageError(isNotFound(error) ? 'storage.not_found' : 'storage.unavailable');
    }
    yield* body;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === 'NotFound' ||
      error.name === 'NoSuchKey' ||
      error.name === 'NoSuchVersion' ||
      error.$metadata.httpStatusCode === 404)
  );
}
