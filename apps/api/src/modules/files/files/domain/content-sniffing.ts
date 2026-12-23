import type { FileContentType } from '@ivu/contracts';

// The magic-byte check (Milestone 1 task 6; threat model data classes,
// OWASP file upload guidance): the declared type of an upload is trusted
// only when the first bytes of the stored object are that type's
// signature. A file named and declared `application/pdf` that is really an
// HTML page or an executable is refused, so a download can never be read by
// a browser as something more dangerous than what was declared.

/** Bytes read from the start of an object for the check. */
export const SNIFF_BYTES = 16;

const SIGNATURES: Readonly<
  Record<Exclude<FileContentType, 'text/csv'>, readonly (readonly number[])[]>
> = {
  // "%PDF-" (ISO 32000-1 section 7.5.2).
  'application/pdf': [[0x25, 0x50, 0x44, 0x46, 0x2d]],
  // The 8-byte PNG signature (RFC 2083 section 3.1).
  'image/png': [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  // SOI marker followed by the start of a marker segment (JPEG, ITU T.81).
  'image/jpeg': [[0xff, 0xd8, 0xff]],
};

/** The content type whose signature `head` starts with, or undefined. */
export function sniffContentType(head: Uint8Array): FileContentType | undefined {
  for (const [type, signatures] of Object.entries(SIGNATURES) as [
    Exclude<FileContentType, 'text/csv'>,
    readonly (readonly number[])[],
  ][]) {
    if (signatures.some((signature) => startsWith(head, signature))) return type;
  }
  return undefined;
}

/**
 * True when the first bytes are plain text: printable ASCII, tab, carriage
 * return and line feed only (Milestone 1 task 32). CSV has no signature, so
 * a declared `text/csv` passes only when its start is plain text and no
 * binary signature; the statement parser then checks every byte again.
 */
export function isPlainTextHead(head: Uint8Array): boolean {
  if (head.length === 0) return false;
  return head.every(
    (byte) => byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e),
  );
}

/** True when the first bytes of the object match the declared type. */
export function matchesDeclaredType(head: Uint8Array, declared: FileContentType): boolean {
  if (declared === 'text/csv') return isPlainTextHead(head) && sniffContentType(head) === undefined;
  return sniffContentType(head) === declared;
}

function startsWith(head: Uint8Array, signature: readonly number[]): boolean {
  if (head.length < signature.length) return false;
  return signature.every((byte, index) => head[index] === byte);
}
