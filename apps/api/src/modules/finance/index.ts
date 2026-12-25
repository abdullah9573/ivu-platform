// Public entry point of the finance module (Milestone 1 task 17): the
// ledger read API, the ledger write paths for finance code, and the
// AccountingExport port. Other code imports it only through this file
// (ADR-009).
//
// Task 18 added finance.idempotency_keys with its purge (the finance write
// routes). Task 31 (payments) still emits no finance event with a consumer:
// the payment is posted in the webhook's own transaction and the portal
// reads it back. Task 28b asks sis whether a book may bill a person, in
// its own transaction, and needs no event either. TODO(M2-5): add
// finance.outbox with its relay and partition maintenance with the first
// finance event that has a consumer: the deposit offer condition (Q-8),
// the follow-up of tasks 18, 31 and 27 (milestone "Follow-ups to merged
// tasks"; decision log 2026-12-22 and 2026-12-26).
export { ACCOUNTING_EXPORT, FinanceModule } from './finance.module.js';
// The worker's finance tasks and the refund notices (Milestone 2 task 6).
export { FINANCE_QUEUE, financeJobSet } from './finance-jobs.js';
export { REFUND_NOTICE_EVENT, readRefundNotice } from './refunds/application/refund-notices.js';
export type { RefundNoticeFacts } from './refunds/application/refund-notices.js';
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
// The refund obligations of an ended franchise's book (Milestone 1 task 51).
export { readExitRefundObligations } from './refunds/application/exit-obligations.js';
export { readCatalogFees } from './fees/application/catalog-fees.js';
// An intake's deposit and the paid deposits (Milestone 2 task 5), for
// modules/admissions.
export {
  PAID_DEPOSIT_BATCH,
  readDepositInvoiceStates,
  readIntakeDeposit,
  readPaidDepositConditions,
} from './fees/application/intake-deposit.js';
export type { DepositInvoiceState, IntakeDeposit } from './fees/application/intake-deposit.js';
export type { DepositFacts, DepositFactsReader } from './shared/application/billed-deposit.js';
// A book's monthly totals for the franchise dashboard (Milestone 1 task 34).
export { readBookStatement } from './invoices/application/book-statement.js';
export type { BookStatementTotal } from './invoices/application/book-statement.js';
export type { CatalogFeeQuery } from './fees/application/catalog-fees.js';
// Hosted checkout and signed payment webhooks (Milestone 1 task 31).
export { createPaymentProvider } from './payments/infrastructure/payment-provider-factory.js';
export type { PaymentProviderConfig } from './payments/infrastructure/payment-provider-factory.js';
export type {
  CheckoutRequest,
  OpenedCheckout,
  PaymentProvider,
  VerifiedWebhookEvent,
} from './payments/domain/payment-provider.js';
export { openProviderAccount } from './payments/application/provider-accounts.js';
// The fake provider's own side (local development and tests only: the fake
// provider is refused outside them, config.ts): a signed webhook as the fake
// sends it and a statement file in the fake's format, so a local run or an
// end-to-end test can play the provider (Milestone 1 task 68).
export { signedFakeWebhook } from './payments/infrastructure/fake-payment-provider.js';
export type { FakeWebhookEvent } from './payments/infrastructure/fake-payment-provider.js';
export { fakeStatementFile } from './reconciliation/infrastructure/fake-statement-parser.js';
export type { OpenProviderAccountInput } from './payments/application/provider-accounts.js';
// Provider statement reconciliation (Milestone 1 task 32).
export { createStatementParser } from './reconciliation/infrastructure/statement-parser-factory.js';
export type { StatementParserConfig } from './reconciliation/infrastructure/statement-parser-factory.js';
export type {
  ParsedStatement,
  ParsedStatementLine,
  StatementParser,
} from './reconciliation/domain/statement-parser.js';
// The offboarding of an exited franchise (Milestone 1 task 52): its payment
// provider accounts are disabled and its invoices exported.
export {
  disableOffboardedAccounts,
  offboardingExportInvoices,
  offboardingOpenPayments,
} from './payments/application/offboarding-integrations.js';
export type { OffboardingInvoiceRow } from './payments/application/offboarding-integrations.js';
