// Formula-safe CSV of a pilot report (Milestone 1 task 66; CMS-FIN-06;
// OWASP CSV injection). Spreadsheet programs run a cell that starts with
// `=`, `+`, `-` or `@` (and some read a leading tab or carriage return the
// same way) as a formula. Report amounts are never negative (each has its
// side in its own column), and every cell that starts with one of these
// characters is written with a leading apostrophe, so it is shown as text
// and never runs. Cells are always quoted, inner quotes doubled; lines end
// with CRLF (RFC 4180).

/** Characters that make a spreadsheet read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** The most rows an export holds (the core export cap is far higher; CMS-FIN-06 row cap). */
export const MAX_REPORT_ROWS = 10_000;

/** The longest period a report covers, in days (both days included). */
export const MAX_REPORT_DAYS = 366;

/** One cell, made safe: quoted, quotes doubled, a formula start defused. */
export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** The whole CSV: the header line, then one line per row, each ending in CRLF. */
export function toCsv(columns: readonly string[], rows: readonly (readonly string[])[]): string {
  return [columns, ...rows].map((row) => `${row.map(csvCell).join(',')}\r\n`).join('');
}

/** Days from `from` to `to`, both included (civil dates, `YYYY-MM-DD`). */
export function periodDays(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}
