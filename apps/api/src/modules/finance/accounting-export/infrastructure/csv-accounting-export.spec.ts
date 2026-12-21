import { AccountingExportError } from '../domain/accounting-export.js';
import { createAccountingExport } from './accounting-export-factory.js';
import { CSV_HEADER, CsvAccountingExport } from './csv-accounting-export.js';

// The CSV fake of the AccountingExport port (FINF-06; Milestone 1 task 17;
// rule "fakes never reach production").

const TENANT = '019b2a00-0000-7000-8000-00000000e001';
const PERIOD = '019b2a00-0000-7000-8000-00000000e002';
const ENTRY = '019b2a00-0000-7000-8000-00000000e003';

function line(overrides: Record<string, unknown> = {}) {
  return {
    entryId: ENTRY,
    effectiveOn: '2026-12-21',
    kind: 'invoice',
    lineNo: 1,
    accountCode: 'student_receivable',
    currency: 'PKR',
    amountMinor: 125000n,
    ...overrides,
  };
}

function codeOf(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof AccountingExportError ? error.code : 'unexpected';
  }
}

describe('CSV accounting export fake (FINF-06)', () => {
  it('refuses to be built outside development and test', () => {
    expect(codeOf(() => new CsvAccountingExport({ nodeEnv: 'production' }))).toBe(
      'finance.accounting_export_outside_development',
    );
    expect(codeOf(() => new CsvAccountingExport({ nodeEnv: 'test' }))).toBeUndefined();
  });

  it('exports posted lines in minor units and keeps the file in memory', async () => {
    const exporter = new CsvAccountingExport({ nodeEnv: 'test' });
    const receipt = await exporter.exportJournal({
      tenantId: TENANT,
      periodId: PERIOD,
      lines: [line(), line({ lineNo: 2, accountCode: 'deferred_tuition', amountMinor: -125000n })],
    });

    expect(receipt).toMatchObject({ provider: 'csv-fake', lineCount: 2 });
    expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exporter.exported[0]?.content).toBe(
      `${CSV_HEADER}\r\n` +
        `${ENTRY},2026-12-21,invoice,1,student_receivable,PKR,125000\r\n` +
        `${ENTRY},2026-12-21,invoice,2,deferred_tuition,PKR,-125000\r\n`,
    );
  });

  it('refuses a float amount or a cell that could start a formula', async () => {
    const exporter = new CsvAccountingExport({ nodeEnv: 'test' });
    for (const bad of [
      line({ amountMinor: 12.5 }),
      line({ amountMinor: 1250 }),
      line({ accountCode: '=HYPERLINK("x")' }),
      line({ kind: '@cmd' }),
      line({ currency: '+PK' }),
    ]) {
      await expect(
        exporter.exportJournal({ tenantId: TENANT, periodId: PERIOD, lines: [bad as never] }),
      ).rejects.toMatchObject({ code: 'finance.accounting_export_line_invalid' });
    }
    expect(exporter.exported).toHaveLength(0);
  });

  it('refuses every export while no accounting system is configured', async () => {
    const exporter = createAccountingExport({
      NODE_ENV: 'production',
      ACCOUNTING_EXPORT_PROVIDER: 'none',
    });
    expect(exporter.provider).toBe('none');
    await expect(
      exporter.exportJournal({ tenantId: TENANT, periodId: PERIOD, lines: [] }),
    ).rejects.toMatchObject({ code: 'finance.accounting_export_not_configured' });
    expect(
      codeOf(() =>
        createAccountingExport({ NODE_ENV: 'production', ACCOUNTING_EXPORT_PROVIDER: 'csv-fake' }),
      ),
    ).toBe('finance.accounting_export_outside_development');
  });
});
