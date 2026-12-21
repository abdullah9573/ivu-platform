import { randomUUID } from 'node:crypto';
import type {
  ObjectHead,
  ObjectStorage,
  PresignedGet,
  PresignedPost,
} from '../domain/object-storage.js';

// In-memory object storage for unit tests (Milestone 1 task 6): versioned
// like the real bucket, so tests can prove that a later write to the same
// key never changes the checked version.

/** A fake versioned bucket. */
export class InMemoryObjectStorage implements ObjectStorage {
  private readonly versions = new Map<string, { versionId: string; bytes: Uint8Array }[]>();

  /** Stores a new version of `key` (as an upload would) and returns its id. */
  put(key: string, bytes: Uint8Array): string {
    const versionId = randomUUID();
    const list = this.versions.get(key) ?? [];
    list.push({ versionId, bytes });
    this.versions.set(key, list);
    return versionId;
  }

  presignUpload(input: {
    readonly key: string;
    readonly expiresInSeconds: number;
  }): Promise<PresignedPost> {
    return Promise.resolve({
      url: 'https://files.example.com/upload',
      fields: { key: input.key },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    });
  }

  presignDownload(input: {
    readonly key: string;
    readonly versionId: string;
    readonly expiresInSeconds: number;
  }): Promise<PresignedGet> {
    return Promise.resolve({
      url: `https://files.example.com/${input.key}?versionId=${input.versionId}`,
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    });
  }

  head(key: string): Promise<ObjectHead | undefined> {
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
    // Two chunks, so readers that join chunks are exercised.
    const middle = Math.floor(version.bytes.length / 2);
    yield version.bytes.subarray(0, middle);
    yield version.bytes.subarray(middle);
  }
}
