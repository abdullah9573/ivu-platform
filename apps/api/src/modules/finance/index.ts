// Public entry point of the finance module (Milestone 1 task 17): the
// ledger read API, the ledger write paths for finance code, and the
// AccountingExport port. Other code imports it only through this file
// (ADR-009).
//
// Task 18 added finance.idempotency_keys with its purge (the finance write
// routes). TODO(M1-31): add finance.outbox with its relay and partition
// maintenance with the first finance event that has a consumer (decision
// log 2026-12-21, task 18).
export { ACCOUNTING_EXPORT, FinanceModule } from './finance.module.js';
export type { FinanceModuleOptions } from './finance.module.js';
export { createAccountingExport } from './accounting-export/infrastructure/accounting-export-factory.js';
export type {
  AccountingExport,
  AccountingExportBatch,
  AccountingExportLine,
  AccountingExportReceipt,
} from './accounting-export/domain/accounting-export.js';
export {
  allocateDocumentNumber,
  openAccountingPeriod,
  openLedgerAccount,
  postJournalEntry,
  reverseJournalEntry,
  setAccountingPeriodStatus,
} from './ledger/application/ledger-writes.js';
export type { OpenLedgerAccountInput } from './ledger/application/ledger-writes.js';
export type {
  JournalEntryKind,
  JournalLineInput,
  PostJournalEntryInput,
  PostedEntry,
  PostingKind,
  ReverseJournalEntryInput,
} from './ledger/domain/journal-entry.js';
export { LedgerError, type LedgerErrorCode } from './ledger/domain/ledger-error.js';
export {
  formatMinorUnits,
  parseMinorUnits,
  requireMinorUnits,
  type Money,
} from './ledger/domain/money.js';
// The fee write paths (task 18), for fixtures and later finance callers;
// routes reach them through their own controllers.
export {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
export type { FinanceWriteRequest } from './shared/application/finance-access.js';
// The public catalog's prices (Milestone 1 task 22), for modules/admissions.
export { readCatalogFees } from './fees/application/catalog-fees.js';
export type { CatalogFeeQuery } from './fees/application/catalog-fees.js';
