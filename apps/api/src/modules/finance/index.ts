// Public entry point of the finance module (Milestone 1 task 17): the
// ledger read API, the ledger write paths for finance code, and the
// AccountingExport port. Other code imports it only through this file
// (ADR-009).
//
// TODO(M1-18): add finance.outbox and finance.idempotency_keys (data model
// 2.18, D9) with the first finance write route or event consumer, together
// with their relay, partition maintenance and purge (decision log
// 2026-12-21, deferral approved by the owner).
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
