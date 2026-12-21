import { createHash, randomUUID } from 'node:crypto';
import {
  AccountingExportError,
  type AccountingExport,
  type AccountingExportBatch,
  type AccountingExportLine,
  type AccountingExportReceipt,
} from '../domain/accounting-export.js';

// The CSV fake of the AccountingExport port (FINF-06; Milestone 1 task 17).
// It renders each batch as CSV and keeps it in memory, so tests and local
// development can see exactly what would be exported; nothing leaves the
// process. It refuses to be built unless the validated config says
// development or test (Milestone 1 rule "fakes never reach production"),
// and the config refuses ACCOUNTING_EXPORT_PROVIDER=csv-fake in production.
//
// Every cell is checked against a strict pattern (IDs, codes, dates and
// integers), so no cell can start a spreadsheet formula (`=`, `+`, `@`) or
// break the CSV; only an amount may start with `-`, and it is all digits.

/** The CSV header, in column order. */
export const CSV_HEADER = 'entry_id,effective_on,kind,line_no,account_code,currency,amount_minor';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KIND = /^[a-z][a-z_]{0,31}$/;
const ACCOUNT_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;

/** One exported file, as the fake keeps it. */
export interface CsvExport {
  readonly reference: string;
  readonly tenantId: string;
  readonly periodId: string;
  readonly content: string;
}

/** Options of the CSV fake. */
export interface CsvAccountingExportOptions {
  /** The validated NODE_ENV; anything but development or test is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
}

function row(line: AccountingExportLine): string {
  if (
    !UUID.test(line.entryId) ||
    !DATE.test(line.effectiveOn) ||
    !KIND.test(line.kind) ||
    !Number.isInteger(line.lineNo) ||
    line.lineNo < 1 ||
    !ACCOUNT_CODE.test(line.accountCode) ||
    !CURRENCY.test(line.currency) ||
    typeof line.amountMinor !== 'bigint'
  ) {
    throw new AccountingExportError('finance.accounting_export_line_invalid');
  }
  return [
    line.entryId,
    line.effectiveOn,
    line.kind,
    String(line.lineNo),
    line.accountCode,
    line.currency,
    line.amountMinor.toString(),
  ].join(',');
}

/** Renders a batch as CSV (header, then one row per line, each ending in CRLF). */
export function renderJournalCsv(batch: AccountingExportBatch): string {
  return [CSV_HEADER, ...batch.lines.map(row)].map((line) => `${line}\r\n`).join('');
}

/** The in-memory CSV accounting export (development and test only). */
export class CsvAccountingExport implements AccountingExport {
  readonly provider = 'csv-fake' as const;
  private readonly files: CsvExport[] = [];

  constructor(options: CsvAccountingExportOptions) {
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new AccountingExportError('finance.accounting_export_outside_development');
    }
  }

  /** Every file exported so far, oldest first. */
  get exported(): readonly CsvExport[] {
    return this.files;
  }

  exportJournal(batch: AccountingExportBatch): Promise<AccountingExportReceipt> {
    if (!UUID.test(batch.tenantId) || !UUID.test(batch.periodId)) {
      return Promise.reject(new AccountingExportError('finance.accounting_export_line_invalid'));
    }
    let content: string;
    try {
      content = renderJournalCsv(batch);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('export failed'));
    }
    const reference = `csv-${randomUUID()}`;
    this.files.push({ reference, tenantId: batch.tenantId, periodId: batch.periodId, content });
    return Promise.resolve({
      provider: this.provider,
      reference,
      lineCount: batch.lines.length,
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    });
  }
}
