import type { AppConfig } from '../../../../platform/index.js';
import {
  UnconfiguredAccountingExport,
  type AccountingExport,
} from '../domain/accounting-export.js';
import { CsvAccountingExport } from './csv-accounting-export.js';

/** The settings the accounting export reads. */
export type AccountingExportConfig = Pick<AppConfig, 'NODE_ENV' | 'ACCOUNTING_EXPORT_PROVIDER'>;

/**
 * The AccountingExport of this process (FINF-06; Milestone 1 task 17):
 * none until finance chooses the accounting system, or the CSV fake, which
 * the config and the fake itself both refuse outside development and test.
 */
export function createAccountingExport(config: AccountingExportConfig): AccountingExport {
  switch (config.ACCOUNTING_EXPORT_PROVIDER) {
    case 'none':
      return new UnconfiguredAccountingExport();
    case 'csv-fake':
      return new CsvAccountingExport({ nodeEnv: config.NODE_ENV });
  }
}
