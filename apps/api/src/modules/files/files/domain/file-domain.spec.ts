import { FileContentTypeSchema, FilePurposeSchema, SelfFilePurposeSchema } from '@ivu/contracts';
import { readFileSync } from 'node:fs';
import { matchesDeclaredType, sniffContentType } from './content-sniffing.js';
import { FILE_PURPOSES } from './file-purposes.js';
import { downloadFileName, fileObjectKey } from './object-key.js';

// The file rules that need no storage (Milestone 1 task 6): the magic-byte
// check, the server-built key and the purpose registry.

/** Permission codes of the reviewed role catalog (Milestone 1 task 1). */
const CATALOG_PERMISSIONS = (
  JSON.parse(
    readFileSync(new URL('../../../../../refdata/role-catalog.json', import.meta.url), 'utf8'),
  ) as { permissions: { code: string }[] }
).permissions.map((permission) => permission.code);

const TENANT = '019b2a00-0000-7000-8000-000000000001';
const FILE = '019b2a00-0000-7000-8000-0000000000f1';
const text = (value: string) => new TextEncoder().encode(value);

describe('magic-byte check (M1-6)', () => {
  it('recognises the signature of each allowed type', () => {
    expect(sniffContentType(text('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffContentType(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe(
      'image/png',
    );
    expect(sniffContentType(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
  });

  it('refuses bytes that are not the declared type', () => {
    expect(matchesDeclaredType(text('<html><script>'), 'application/pdf')).toBe(false);
    expect(matchesDeclaredType(text('MZ\x90\x00'), 'image/png')).toBe(false);
    expect(matchesDeclaredType(text('%PDF-1.7'), 'image/jpeg')).toBe(false);
    expect(matchesDeclaredType(text('%PDF'), 'application/pdf')).toBe(false);
    expect(matchesDeclaredType(new Uint8Array(), 'application/pdf')).toBe(false);
    expect(matchesDeclaredType(text('%PDF-1.4'), 'application/pdf')).toBe(true);
  });

  it('has a signature for every binary contract type, and zero bytes match none', () => {
    const samples: Record<string, Uint8Array> = {
      'application/pdf': text('%PDF-1.7'),
      'image/png': Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      'image/jpeg': Uint8Array.of(0xff, 0xd8, 0xff, 0xdb),
    };
    for (const type of FileContentTypeSchema.options.filter((option) => option !== 'text/csv')) {
      expect(sniffContentType(samples[type]!)).toBe(type);
    }
    expect(sniffContentType(new Uint8Array(16))).toBeUndefined();
  });

  it('accepts a declared CSV only when its start is plain text (M1-32)', () => {
    expect(matchesDeclaredType(text('ivu-fake-statement-v1\r\n'), 'text/csv')).toBe(true);
    expect(matchesDeclaredType(text('%PDF-1.7\n'), 'text/csv')).toBe(false);
    expect(matchesDeclaredType(Uint8Array.of(0x4d, 0x5a, 0x90, 0x00), 'text/csv')).toBe(false);
    expect(matchesDeclaredType(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), 'text/csv')).toBe(false);
    expect(matchesDeclaredType(new Uint8Array(), 'text/csv')).toBe(false);
    expect(matchesDeclaredType(text('a,b\n'), 'application/pdf')).toBe(false);
  });
});

describe('object key (M1-6, D11)', () => {
  it('puts files under their tenant prefix and sensitive files under their own prefix', () => {
    expect(fileObjectKey({ tenantId: TENANT, fileId: FILE, classification: 'confidential' })).toBe(
      `tenants/${TENANT}/files/${FILE}`,
    );
    expect(fileObjectKey({ tenantId: TENANT, fileId: FILE, classification: 'sensitive' })).toBe(
      `sensitive/${TENANT}/files/${FILE}`,
    );
  });

  it('names a download by id and type only', () => {
    expect(downloadFileName(FILE, 'application/pdf')).toBe(`file-${FILE}.pdf`);
    expect(downloadFileName(FILE, 'image/jpeg')).toBe(`file-${FILE}.jpg`);
    expect(downloadFileName(FILE, 'text/csv')).toBe(`file-${FILE}.csv`);
  });
});

describe('purpose registry (M1-6)', () => {
  it('defines every contract purpose with allowed types and a limit inside the contract', () => {
    for (const purpose of FilePurposeSchema.options) {
      const definition = FILE_PURPOSES[purpose];
      expect(definition.contentTypes.length).toBeGreaterThan(0);
      expect(definition.maxBytes).toBeGreaterThan(0);
      expect(definition.maxBytes).toBeLessThanOrEqual(100 * 1024 * 1024);
      expect(definition.retentionCategory).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
      expect(definition.module).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
      // Who may upload: known role permissions, never the generic file ones;
      // a self purpose has none, so no tenant route accepts it (task 19).
      expect(definition.uploadPermissions.length > 0).toBe(definition.selfUpload !== true);
      for (const code of definition.uploadPermissions) {
        expect(CATALOG_PERMISSIONS).toContain(code);
        expect(code.startsWith('core.file.')).toBe(false);
      }
      // No sensitive purpose until assignment-based access exists (02 D15).
      expect(definition.classification).not.toBe('sensitive');
    }
  });

  it('marks exactly the contract self purposes as self uploads (M1-19)', () => {
    const selfPurposes = FilePurposeSchema.options.filter(
      (purpose) => FILE_PURPOSES[purpose].selfUpload === true,
    );
    expect(selfPurposes).toEqual([...SelfFilePurposeSchema.options]);
    // The database's self policies name exactly this purpose (20261222110400).
    expect(selfPurposes).toEqual(['franchise.application']);
  });
});
