import { createHash } from 'node:crypto';
import type { MalwareScanner, ScanVerdict } from '../../scanning/domain/malware-scanner.js';
import {
  EICAR_TEST_STRING,
  LocalFakeMalwareScanner,
} from '../../scanning/infrastructure/local-fake-malware-scanner.js';
import { InMemoryObjectStorage } from '../../storage/testing/in-memory-object-storage.js';
import { BucketNotVersionedError, verifyStoredObject, type DeclaredFile } from './verify-object.js';

// The object checks (Milestone 1 task 6 "Done when"): size, SHA-256, malware
// scan and magic bytes, on the pinned version only.

const KEY =
  'tenants/019b2a00-0000-7000-8000-000000000001/files/019b2a00-0000-7000-8000-0000000000f1';
const encode = (value: string) => new TextEncoder().encode(value);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

function declared(bytes: Uint8Array, change: Partial<DeclaredFile> = {}): DeclaredFile {
  return {
    key: KEY,
    sizeBytes: bytes.length,
    sha256: sha(bytes),
    contentType: 'application/pdf',
    ...change,
  };
}

function setup() {
  const storage = new InMemoryObjectStorage();
  const scanner = new LocalFakeMalwareScanner({ nodeEnv: 'test', storage });
  return { storage, scanner, deps: { storage, scanner } };
}

describe('verifyStoredObject (M1-6)', () => {
  it('accepts a clean PDF whose size, hash and signature match, pinning its version', async () => {
    const { storage, deps } = setup();
    const bytes = encode('%PDF-1.7\nexample document\n');
    const versionId = storage.put(KEY, bytes);

    expect(await verifyStoredObject(deps, declared(bytes))).toEqual({
      kind: 'available',
      versionId,
    });
  });

  it('rejects the EICAR test file as infected', async () => {
    const { storage, deps } = setup();
    const bytes = encode(`%PDF-1.4\n${EICAR_TEST_STRING}\n`);
    storage.put(KEY, bytes);

    expect(await verifyStoredObject(deps, declared(bytes))).toMatchObject({
      kind: 'rejected',
      reason: 'infected',
      scanStatus: 'infected',
    });
  });

  it('rejects bytes that do not match the declared type', async () => {
    const { storage, deps } = setup();
    const bytes = encode('<html><script>alert(1)</script></html>');
    storage.put(KEY, bytes);

    expect(await verifyStoredObject(deps, declared(bytes))).toMatchObject({
      kind: 'rejected',
      reason: 'type_mismatch',
      scanStatus: 'clean',
    });
    // A PNG declared as a JPEG is refused too.
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2);
    storage.put(KEY, png);
    expect(
      await verifyStoredObject(deps, declared(png, { contentType: 'image/jpeg' })),
    ).toMatchObject({ kind: 'rejected', reason: 'type_mismatch' });
  });

  it('rejects a missing object, another size and another hash before scanning', async () => {
    const { storage, deps } = setup();
    expect(await verifyStoredObject(deps, declared(encode('%PDF-1.7')))).toMatchObject({
      kind: 'rejected',
      reason: 'object_missing',
      scanStatus: 'pending',
    });
    const bytes = encode('%PDF-1.7\nexample\n');
    storage.put(KEY, bytes);
    expect(
      await verifyStoredObject(deps, declared(bytes, { sizeBytes: bytes.length - 1 })),
    ).toMatchObject({ kind: 'rejected', reason: 'size_mismatch' });
    expect(
      await verifyStoredObject(deps, declared(bytes, { sha256: sha(encode('other')) })),
    ).toMatchObject({ kind: 'rejected', reason: 'checksum_mismatch', scanStatus: 'pending' });
  });

  it('waits while the scan is unfinished and rejects a scan error (fail closed)', async () => {
    const { storage } = setup();
    const bytes = encode('%PDF-1.7\nexample\n');
    storage.put(KEY, bytes);
    const scanner = (verdict: ScanVerdict): MalwareScanner => ({
      scanner: 'guardduty',
      scan: () => Promise.resolve(verdict),
    });

    expect(
      await verifyStoredObject(
        { storage, scanner: scanner({ status: 'pending' }) },
        declared(bytes),
      ),
    ).toEqual({ kind: 'scan_pending' });
    expect(
      await verifyStoredObject(
        { storage, scanner: scanner({ status: 'error', code: 'guardduty.failed' }) },
        declared(bytes),
      ),
    ).toMatchObject({ kind: 'rejected', reason: 'scan_failed', scanStatus: 'error' });
  });

  it('checks the current version and never a version the client wrote later', async () => {
    const { storage, deps } = setup();
    const first = encode('%PDF-1.7\nfirst\n');
    const firstVersion = storage.put(KEY, first);
    const outcome = await verifyStoredObject(deps, declared(first));
    // A later write makes a new version; the pinned one stays the checked one.
    storage.put(KEY, encode(`%PDF-1.7\n${EICAR_TEST_STRING}`));

    expect(outcome).toEqual({ kind: 'available', versionId: firstVersion });
  });

  it.each([
    ['without versioning', undefined],
    ['with versioning suspended (version id "null")', 'null'],
  ])('refuses a bucket %s', async (_label, versionId) => {
    const storage = {
      ...new InMemoryObjectStorage(),
      head: () => Promise.resolve({ sizeBytes: 1, versionId }),
    } as unknown as InMemoryObjectStorage;
    const scanner = new LocalFakeMalwareScanner({ nodeEnv: 'test', storage });

    await expect(
      verifyStoredObject({ storage, scanner }, declared(encode('x'))),
    ).rejects.toBeInstanceOf(BucketNotVersionedError);
  });
});
