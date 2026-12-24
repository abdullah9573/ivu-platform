import { createHash, randomUUID } from 'node:crypto';
import type { ObjectStorage, ObjectWriter } from '../../modules/files/index.js';

// The file store of the CMS pilot journey (Milestone 1 task 68): a fake
// versioned bucket in memory, so the journey needs no S3 emulator. The only
// hop it stands in for is the browser's presigned POST to S3: the journey
// puts the bytes at the key the API signed (`receiveUpload`), and everything
// after it (completion, the worker's checks, presigned downloads, generated
// letters) runs through the real code.

type UploadInput = Parameters<ObjectStorage['presignUpload']>[0];
type DownloadInput = Parameters<ObjectStorage['presignDownload']>[0];
type WriteInput = Parameters<ObjectWriter['put']>[0];

/** The presigned upload of one file, as the API answered it. */
export interface PilotUpload {
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** A fake versioned bucket that the API, the worker job and the journey share. */
export class PilotStorage implements ObjectStorage, ObjectWriter {
  private readonly versions = new Map<string, { versionId: string; bytes: Uint8Array }[]>();

  /** Stores the bytes the browser would send to the presigned POST (key from its fields). */
  receiveUpload(upload: PilotUpload, bytes: Uint8Array): void {
    const key = upload.fields.key;
    if (key === undefined) throw new Error('the presigned upload names no key');
    this.store(key, bytes);
  }

  presignUpload(input: UploadInput) {
    return Promise.resolve({
      url: 'https://files.example.com/upload',
      fields: { key: input.key },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    });
  }

  presignDownload(input: DownloadInput) {
    return Promise.resolve({
      url: `https://files.example.com/${input.key}?versionId=${input.versionId}`,
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    });
  }

  head(key: string) {
    const latest = this.versions.get(key)?.at(-1);
    return Promise.resolve(
      latest === undefined
        ? undefined
        : { sizeBytes: latest.bytes.length, versionId: latest.versionId },
    );
  }

  async *read(key: string, versionId: string): AsyncIterable<Uint8Array> {
    const version = this.versions.get(key)?.find((entry) => entry.versionId === versionId);
    if (version === undefined) throw new Error('storage.not_found');
    yield version.bytes;
  }

  put(input: WriteInput): Promise<void> {
    const digest = createHash('sha256').update(input.bytes).digest('base64');
    if (digest !== input.sha256Base64) return Promise.reject(new Error('storage.bad_digest'));
    this.store(input.key, input.bytes);
    return Promise.resolve();
  }

  private store(key: string, bytes: Uint8Array): void {
    const list = this.versions.get(key) ?? [];
    list.push({ versionId: randomUUID(), bytes });
    this.versions.set(key, list);
  }
}

/** The hex SHA-256 the upload request declares. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A small fake PDF: the magic bytes the worker checks, then fake text. */
export function fakePdf(label: string): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.4\n% Example document: ${label}\n%%EOF\n`);
}
