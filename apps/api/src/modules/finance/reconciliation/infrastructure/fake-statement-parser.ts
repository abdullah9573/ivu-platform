import { ReconciliationError } from '../domain/reconciliation-error.js';
import {
  MAX_STATEMENT_BYTES,
  MAX_STATEMENT_LINES,
  STATEMENT_LINE_KINDS,
  type ParsedStatement,
  type ParsedStatementLine,
  type StatementLineKind,
  type StatementParser,
} from '../domain/statement-parser.js';

// The fake provider's statement format (Milestone 1 task 32; Q-7: the
// provider is not chosen yet). Plain ASCII CSV without quoting, CRLF or LF
// line ends, exactly:
//
//   ivu-fake-statement-v1
//   statement_ref,account_ref,currency,period_start,period_end
//   <ref>,<account ref>,<ISO 4217>,<YYYY-MM-DD>,<YYYY-MM-DD>
//   line_no,kind,provider_ref,amount_minor,booked_on
//   1,charge,<payment ref>,<positive minor units>,<YYYY-MM-DD>
//   ...
//
// Amounts are positive integers of minor units; the kind (charge, refund,
// fee, payout, dispute) says which way the money moved. The parser is
// strict and fails closed on the whole file:
//
// - at most MAX_STATEMENT_BYTES bytes and MAX_STATEMENT_LINES lines, checked
//   before any line is parsed;
// - only printable ASCII, comma, CR and LF: a NUL, a byte order mark, a
//   non-ASCII byte or a tab refuses the file;
// - a cell that a spreadsheet would run as a formula (starting with `=`,
//   `+`, `-`, `@`, a tab or CR; OWASP CSV injection) refuses the file with
//   its own code, before any other check of the cell;
// - every other cell must match its column's pattern exactly.
//
// A stand-in: it refuses to be built outside development and test, like
// every fake (Milestone 1 rule "fakes never reach production").

/** The first line of a fake statement file. */
export const FAKE_STATEMENT_FORMAT = 'ivu-fake-statement-v1';

const HEADER = 'statement_ref,account_ref,currency,period_start,period_end';
const LINE_HEADER = 'line_no,kind,provider_ref,amount_minor,booked_on';
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LINE_NO = /^[1-9][0-9]{0,3}$/;
const AMOUNT = /^[1-9][0-9]{0,14}$/;
const FORMULA_START = new Set(['=', '+', '-', '@', '\t', '\r']);
/** Longest line accepted; longer ones are malformed. */
const MAX_LINE_LENGTH = 512;
const KINDS = new Set<string>(STATEMENT_LINE_KINDS);

function malformed(): ReconciliationError {
  return new ReconciliationError('finance.statement_malformed');
}

/** A calendar date `YYYY-MM-DD` between 2000 and 2199, or a refusal. */
function civilDate(cell: string): string {
  const match = DATE.exec(cell);
  if (match === null) throw malformed();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 2000 ||
    year > 2199 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw malformed();
  }
  return cell;
}

/** Splits one line into cells, refusing formula cells first. */
function cells(line: string, expected: number): string[] {
  const parts = line.split(',');
  for (const cell of parts) {
    if (cell.length > 0 && FORMULA_START.has(cell[0]!)) {
      throw new ReconciliationError('finance.statement_formula_cell');
    }
  }
  if (parts.length !== expected) throw malformed();
  return parts;
}

/** Parses the statement's line rows (after the four header rows), in file order. */
function parseLines(
  rows: readonly string[],
  periodStart: string,
  periodEnd: string,
): ParsedStatementLine[] {
  const lines: ParsedStatementLine[] = [];
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const [lineNo, kind, providerRef, amount, booked] = cells(row, 5) as [
      string,
      string,
      string,
      string,
      string,
    ];
    // Lines are numbered 1, 2, 3, ... in file order.
    if (!LINE_NO.test(lineNo) || Number(lineNo) !== index + 1) throw malformed();
    if (!KINDS.has(kind) || !REF.test(providerRef) || !AMOUNT.test(amount)) throw malformed();
    const bookedOn = civilDate(booked);
    if (bookedOn < periodStart || bookedOn > periodEnd) throw malformed();
    const key = `${kind}/${providerRef}`;
    if (seen.has(key)) throw new ReconciliationError('finance.statement_duplicate_line');
    seen.add(key);
    lines.push({
      lineNo: index + 1,
      kind: kind as StatementLineKind,
      providerRef,
      amountMinor: BigInt(amount),
      bookedOn,
    });
  }
  return lines;
}

/** The fake provider's statement parser. */
export class FakeStatementParser implements StatementParser {
  readonly provider = 'fake';
  readonly format = FAKE_STATEMENT_FORMAT;

  constructor(options: { readonly nodeEnv: string }) {
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new ReconciliationError('finance.statement_parser_unavailable');
    }
  }

  parse(bytes: Uint8Array): ParsedStatement {
    if (bytes.length > MAX_STATEMENT_BYTES) {
      throw new ReconciliationError('finance.statement_too_large');
    }
    for (const byte of bytes) {
      // Printable ASCII, CR and LF only (no NUL, BOM, tab or non-ASCII).
      if (!(byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e))) throw malformed();
    }
    const text = new TextDecoder('ascii').decode(bytes);
    const rows = text.split('\n').map((row) => (row.endsWith('\r') ? row.slice(0, -1) : row));
    // One trailing line end is allowed; an empty line anywhere else is not.
    if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
    // The row cap comes before any line is parsed (task 32 "Done when").
    if (rows.length - 4 > MAX_STATEMENT_LINES) {
      throw new ReconciliationError('finance.statement_too_many_rows');
    }
    if (rows.some((row) => row.length > MAX_LINE_LENGTH)) throw malformed();
    if (rows.length < 4 || rows[0] !== FAKE_STATEMENT_FORMAT) throw malformed();
    if (rows[1] !== HEADER || rows[3] !== LINE_HEADER) throw malformed();

    const [statementRef, accountRef, currency, start, end] = cells(rows[2]!, 5) as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (!REF.test(statementRef) || !REF.test(accountRef) || !CURRENCY.test(currency)) {
      throw malformed();
    }
    const periodStart = civilDate(start);
    const periodEnd = civilDate(end);
    if (periodStart > periodEnd) throw malformed();

    const lines = parseLines(rows.slice(4), periodStart, periodEnd);
    return {
      format: this.format,
      statementRef,
      accountRef,
      currency,
      periodStart,
      periodEnd,
      lines,
    };
  }
}

/** Builds a fake statement file, for tests and local tools (fake data only). */
export function fakeStatementFile(input: {
  readonly statementRef: string;
  readonly accountRef: string;
  readonly currency: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly lines: readonly {
    readonly kind: StatementLineKind;
    readonly providerRef: string;
    readonly amountMinor: string;
    readonly bookedOn: string;
  }[];
}): Uint8Array {
  const rows = [
    FAKE_STATEMENT_FORMAT,
    HEADER,
    [input.statementRef, input.accountRef, input.currency, input.periodStart, input.periodEnd].join(
      ',',
    ),
    LINE_HEADER,
    ...input.lines.map((line, index) =>
      [index + 1, line.kind, line.providerRef, line.amountMinor, line.bookedOn].join(','),
    ),
  ];
  return new TextEncoder().encode(`${rows.join('\r\n')}\r\n`);
}
