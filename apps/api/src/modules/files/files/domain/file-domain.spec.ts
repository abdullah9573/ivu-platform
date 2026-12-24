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
      // a purpose that is not a self purpose always names some (task 19);
      // a generated purpose names none and is never a self purpose (task 58).
      if (definition.generated === true) {
        expect(definition.uploadPermissions).toEqual([]);
        expect(definition.selfUpload).toBeUndefined();
      } else if (definition.selfUpload !== true) {
        expect(definition.uploadPermissions.length).toBeGreaterThan(0);
      }
      for (const code of definition.uploadPermissions) {
        expect(CATALOG_PERMISSIONS).toContain(code);
        expect(code.startsWith('core.file.')).toBe(false);
      }
      // The one sensitive purpose is the applicant's identity document (task
      // 24, Decisions 51): uploaded only by its owner, never on a tenant
      // route, until assignment-based staff access exists (02 D15, task 26).
      if (definition.classification === 'sensitive') {
        expect(purpose).toBe('admissions.identity_document');
        expect(definition.selfUpload).toBe(true);
        expect(definition.uploadPermissions).toEqual([]);
      }
    }
  });

  it('keeps applicant evidence a staff purpose too, and identity documents self only (M1-24)', () => {
    expect(FILE_PURPOSES['admissions.evidence'].selfUpload).toBe(true);
    expect(FILE_PURPOSES['admissions.evidence'].uploadPermissions.length).toBeGreaterThan(0);
    expect(FILE_PURPOSES['admissions.evidence'].classification).toBe('confidential');
    expect(FILE_PURPOSES['admissions.identity_document'].classification).toBe('sensitive');
    expect(FILE_PURPOSES['admissions.identity_document'].uploadPermissions).toEqual([]);
  });

  it('marks exactly the contract self purposes as self uploads (M1-19)', () => {
    const selfPurposes = FilePurposeSchema.options.filter(
      (purpose) => FILE_PURPOSES[purpose].selfUpload === true,
    );
    expect([...selfPurposes].sort()).toEqual([...SelfFilePurposeSchema.options].sort());
    // The database's self policies name exactly these purposes
    // (20261222110400 and 20261223130250).
    expect([...selfPurposes].sort()).toEqual([
      'admissions.evidence',
      'admissions.identity_document',
      'franchise.application',
    ]);
  });

  it('names reviewers only for staff evidence of a decided case, never for sensitive or applicant files (M1-6b)', () => {
    const reviewed = Object.fromEntries(
      FilePurposeSchema.options
        .filter((purpose) => (FILE_PURPOSES[purpose].reviewPermissions ?? []).length > 0)
        .map((purpose) => [purpose, FILE_PURPOSES[purpose].reviewPermissions]),
    );
    // The decider of each case's decide route (tasks 19 to 21, Decisions 53).
    expect(reviewed).toEqual({
      'franchise.due_diligence': ['franchise.application.decide'],
      'franchise.agreement': ['franchise.agreement.approve'],
      'franchise.onboarding_evidence': ['franchise.lifecycle.activate'],
      'franchise.staff_check': ['franchise.lifecycle.activate'],
      'franchise.teach_out_plan': ['franchise.lifecycle.activate'],
      'franchise.teach_out_funding': ['franchise.funding.check'],
    });
    for (const [purpose, codes] of Object.entries(reviewed)) {
      const definition = FILE_PURPOSES[purpose as keyof typeof FILE_PURPOSES];
      expect(definition.classification).not.toBe('sensitive');
      // Applicants' own uploads wait for the nosniff header (task 12).
      expect(definition.selfUpload).not.toBe(true);
      for (const code of codes ?? []) {
        expect(CATALOG_PERMISSIONS).toContain(code);
        expect(code.startsWith('core.file.')).toBe(false);
      }
    }
  });
});
