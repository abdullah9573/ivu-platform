import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DOCUMENT_TYPES,
  type FileRejectionReason,
  type FileScanStatus,
  type FileStatus,
  type RegisteredPerson,
  type RegisterPersonRequest,
} from './contracts';

/** The text between `start` and the next `end` in `text`, or '' when either is missing. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from < 0) return '';
  const to = text.indexOf(end, from + start.length);
  return to < 0 ? '' : text.slice(from + start.length, to);
}

describe('the copy of the POST /v1/registrations contract (task 2)', () => {
  // The API owns the contract (packages/contracts). Reading its source as text keeps this copy in
  // step without the package's build output, as the GET /v1/me copy does.
  const source = readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../../../packages/contracts/src/identity/self-service.ts',
    ),
    'utf8',
  );
  // Plain string search, not a RegExp built from a name (semgrep detect-non-literal-regexp).
  const schema = (name: string) => between(source, `export const ${name} = z.strictObject({`, '})');
  const fields = (body: string) => [...body.matchAll(/([a-zA-Z]+):/g)].map((m) => m[1]).sort();

  it('sends names only, never an email (IDN-3)', () => {
    const request: RegisterPersonRequest = { givenName: 'Example', familyName: 'Applicant' };
    expect(fields(schema('RegisterPersonRequestSchema'))).toEqual(Object.keys(request).sort());
    expect(schema('RegisterPersonRequestSchema')).not.toMatch(/email/i);
  });

  it('answers with the person id only', () => {
    const answer: RegisteredPerson = { personId: '00000000-0000-4000-8000-000000000001' };
    expect(fields(schema('RegisteredPersonSchema'))).toEqual(Object.keys(answer));
  });
});

describe('the copy of the task 6 file contract', () => {
  const source = readFileSync(
    path.resolve(import.meta.dirname, '../../../../../packages/contracts/src/files/files.ts'),
    'utf8',
  );
  const choices = (name: string) =>
    between(source, `export const ${name} = z.enum([`, '])')
      .split(',')
      .map((v) => v.trim().replace(/'/g, ''))
      .filter(Boolean);

  it('declares the same file types', () => {
    expect(choices('FileContentTypeSchema')).toEqual([...DOCUMENT_TYPES]);
  });

  it('has the same statuses, scan results and rejection reasons', () => {
    const status: FileStatus[] = ['awaiting_upload', 'uploaded', 'available', 'rejected'];
    const scan: FileScanStatus[] = ['pending', 'clean', 'infected', 'error'];
    const reasons: FileRejectionReason[] = [
      'object_missing',
      'size_mismatch',
      'checksum_mismatch',
      'infected',
      'scan_failed',
      'type_mismatch',
    ];
    expect(choices('FileStatusSchema')).toEqual(status);
    expect(choices('FileScanStatusSchema')).toEqual(scan);
    expect(choices('FileRejectionReasonSchema')).toEqual(reasons);
    expect(choices('FilePurposeSchema')).toContain('admissions.evidence');
  });
});
