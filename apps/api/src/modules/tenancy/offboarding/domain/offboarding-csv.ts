// Formula-safe CSV of an exited franchise's operational records, for its
// offboarding export (Milestone 1 task 52; SRS TEN-09; OWASP CSV injection).
// Spreadsheet programs run a cell that starts with `=`, `+`, `-` or `@`
// (some also a leading tab or carriage return) as a formula; every such
// cell gets a leading apostrophe, so it is shown as text. Cells are always
// quoted, inner quotes doubled; lines end with CRLF (RFC 4180). Without a
// recorded lawful basis the rows are counts per record type and status;
// with one, one row per record (ids, statuses, codes, dates and the
// student numbers).

/** Characters that make a spreadsheet read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** The package's columns, in order. */
export const OFFBOARDING_CSV_COLUMNS = [
  'record_type',
  'record_id',
  'status',
  'code',
  'date',
  'end_date',
  'count',
] as const;

/** One record of the package. */
export interface OffboardingCsvRow {
  readonly recordType: 'lead' | 'application' | 'program_enrollment' | 'invoice';
  /** The record's id; null on a count row. */
  readonly recordId: string | null;
  readonly status: string;
  /** A campaign code, an invoice number or (with a lawful basis) a student number. */
  readonly code: string | null;
  readonly date: string | null;
  readonly endDate: string | null;
  /** How many records the row stands for: 1 per record, or the count of a status. */
  readonly count: number;
}

/** One cell, made safe: quoted, quotes doubled, a formula start defused. */
export function offboardingCsvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** The whole package: the header line, then one line per record, each ending in CRLF. */
export function offboardingCsv(rows: readonly OffboardingCsvRow[]): string {
  const lines = [
    [...OFFBOARDING_CSV_COLUMNS],
    ...rows.map((row) => [
      row.recordType,
      row.recordId ?? '',
      row.status,
      row.code ?? '',
      row.date ?? '',
      row.endDate ?? '',
      String(row.count),
    ]),
  ];
  return lines.map((line) => `${line.map(offboardingCsvCell).join(',')}\r\n`).join('');
}
