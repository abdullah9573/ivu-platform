// The StatementParser port (Milestone 1 task 32; FINF-05; AGENTS.md section
// 4: every outside company sits behind one interface, with a fake until the
// real one is chosen). Each payment provider has its own statement format;
// the parser turns the checked bytes of one statement file into a statement
// header and lines, or refuses the whole file with a fixed code. A parser
// never echoes a cell in an error (the file may hold anything), never
// accepts a cell a spreadsheet would run as a formula, and stops at its byte
// and row caps before doing any work with the rest.

/** What a statement line records (data model 2.11 `statement_lines.kind`). */
export const STATEMENT_LINE_KINDS = ['charge', 'refund', 'fee', 'payout', 'dispute'] as const;

/** A statement line kind. */
export type StatementLineKind = (typeof STATEMENT_LINE_KINDS)[number];

/** One parsed line: a positive amount; the kind gives the direction. */
export interface ParsedStatementLine {
  readonly lineNo: number;
  readonly kind: StatementLineKind;
  readonly providerRef: string;
  readonly amountMinor: bigint;
  /** The day the provider booked it, `YYYY-MM-DD`. */
  readonly bookedOn: string;
}

/** One parsed statement. */
export interface ParsedStatement {
  readonly format: string;
  readonly statementRef: string;
  /** The provider's account reference the statement belongs to. */
  readonly accountRef: string;
  readonly currency: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly lines: readonly ParsedStatementLine[];
}

/** Lines of one statement, at most (the import's row cap). */
export const MAX_STATEMENT_LINES = 5000;

/** Bytes of one statement file, at most (also the upload purpose's limit). */
export const MAX_STATEMENT_BYTES = 1024 * 1024;

/** Parses one provider's statement files. */
export interface StatementParser {
  /** The provider code of the PaymentProvider whose statements it reads. */
  readonly provider: string;
  /** The format name stored with every statement it parsed. */
  readonly format: string;
  /**
   * Parses the whole file or throws ReconciliationError with a fixed code:
   * `finance.statement_too_large`, `finance.statement_too_many_rows`,
   * `finance.statement_formula_cell`, `finance.statement_malformed` or
   * `finance.statement_duplicate_line`.
   */
  parse(bytes: Uint8Array): ParsedStatement;
}
