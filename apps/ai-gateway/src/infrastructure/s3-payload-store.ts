import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { GatewayConfig } from '../config/config.js';
import type { PayloadStore } from '../model-calls/application/ports.js';

// Run payloads on S3 (the local emulator in development): the redacted
// prompt and the answer of each run, under ai-runs/<tenant>/<run>/ (data
// model 2.10: inputs and outputs by S3 key and hash). Each key names a new
// UUIDv7 run, so an object is written once; the bucket is versioned, so even
// a mistaken second write keeps the first, and the run row's SHA-256 says
// which version is the record. The gateway never reads them back; readers
// come with AI governance (task 44).
// TODO(M2-66): per-tenant KMS keys (SSE-KMS) and the bucket's 13-month
// lifecycle rule, with the AWS work (data model 2.10 "payloads are
// encrypted per tenant").

/** Writes run payloads to one bucket. */
export class S3PayloadStore implements PayloadStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async put(key: string, body: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json',
      }),
    );
  }
}

/** The S3 client of the gateway (the emulator endpoint only outside production). */
export function createPayloadS3Client(config: GatewayConfig): S3Client {
  return new S3Client({
    region: config.AWS_REGION,
    ...(config.AWS_ENDPOINT_URL === undefined
      ? {}
      : { endpoint: config.AWS_ENDPOINT_URL, forcePathStyle: true }),
  });
}
