import { createHash } from 'node:crypto';

// Hashes of the reference-data files (Milestone 1 task 1; D23): canonical
// JSON, so equal data hashes equally, and the hash an approver record pins.

/** JSON with object keys sorted at every level, so equal data hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 (hex) of a string. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The hash an approver record pins: the file's data without its approvals. */
export function approvedDataHash(content: Readonly<Record<string, unknown>>): string {
  const data: Record<string, unknown> = { ...content };
  delete data['approvals'];
  return sha256Hex(canonicalJson(data));
}
