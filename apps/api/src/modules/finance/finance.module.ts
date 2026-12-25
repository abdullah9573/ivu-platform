import { Module, type DynamicModule } from '@nestjs/common';
import type { AccountingExport } from './accounting-export/domain/accounting-export.js';
import type { PersonalDataKeyStore } from '../../platform/index.js';
import type { DepositFactsReader } from './shared/application/billed-deposit.js';
import { AwardsController } from './awards/api/awards.controller.js';
import { FeesController } from './fees/api/fees.controller.js';
import {
  DEPOSIT_FACTS,
  FINANCE_CLOCK,
  FINANCE_KEY_STORE,
  InvoicesController,
} from './invoices/api/invoices.controller.js';
import { LedgerController } from './ledger/api/ledger.controller.js';
import { CheckoutController, PAYMENT_PROVIDER } from './payments/api/checkout.controller.js';
import {
  PaymentWebhooksController,
  WEBHOOK_DEPS,
} from './payments/api/payment-webhooks.controller.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import type { WebhookDeps } from './payments/application/webhooks.js';
import type { PaymentProvider } from './payments/domain/payment-provider.js';
import {
  API_DATABASE,
  loggingAlertSink,
  type AlertSink,
  type CounterStore,
  type DatabaseClients,
} from '../../platform/index.js';
import type { ObjectStorage } from '../files/index.js';
import {
  RECONCILIATION_ALERT_SINK,
  RECONCILIATION_FILE_STORAGE,
  ReconciliationController,
  STATEMENT_PARSER,
} from './reconciliation/api/reconciliation.controller.js';
import { StatementFilesController } from './reconciliation/api/statement-files.controller.js';
import { RefundRulesController } from './refunds/api/refund-rules.controller.js';
import { RefundsController } from './refunds/api/refunds.controller.js';
import { RoyaltyRulesController } from './royalties/api/royalty-rules.controller.js';
import { ReportsController } from './reports/api/reports.controller.js';
import { StudentFeesController } from './payments/api/student-fees.controller.js';
import { FranchiseHqViewController } from './reports/api/franchise-hq-view.controller.js';
import type { StatementParser } from './reconciliation/domain/statement-parser.js';

/** Injection token of the process's AccountingExport (FINF-06). */
export const ACCOUNTING_EXPORT = Symbol('ACCOUNTING_EXPORT');

/** Options of the finance module. */
export interface FinanceModuleOptions {
  /** The accounting export of this environment (createAccountingExport). */
  readonly accountingExport: AccountingExport;
  /** The key store that encrypts bill-to copies under each book's finance key. */
  readonly keyStore: PersonalDataKeyStore;
  /** The clock that checks document dates; tests inject one. */
  readonly now?: () => Date;
  /** The payment provider of this environment (createPaymentProvider, task 31). */
  readonly paymentProvider: PaymentProvider;
  /** The counters of the webhook rate limit and refusal aggregates (Valkey; task 31). */
  readonly counters: CounterStore;
  /** PAYMENT_WEBHOOK_RATE_LIMIT_PER_MINUTE. */
  readonly webhookRatePerMinute: number;
  /** The files' object storage, read for provider statement files (task 32). */
  readonly fileStorage: ObjectStorage;
  /** The configured provider's statement parser (createStatementParser, task 32). */
  readonly statementParser: StatementParser | undefined;
  /** Where the out-of-balance alert goes; defaults to the logging sink (task 32). */
  readonly alert?: AlertSink;
  /**
   * Admissions' deposit facts (readDepositBillingFacts, Milestone 2 task 5),
   * wired by the app shell so finance never imports admissions; without it
   * no deposit invoice can be drafted or issued.
   */
  readonly depositFacts?: DepositFactsReader;
}

/**
 * The finance module (Milestone 1 tasks 17, 18 and 31): the ledger read
 * routes for finance roles, the AccountingExport port, the fee schedule,
 * student award, invoice and credit-note routes (task 18), and the
 * student's hosted checkout with the signed payment webhook behind the
 * PaymentProvider port (task 31), and provider statement reconciliation
 * behind the StatementParser port (task 32), and refunds with dual approval
 * and the franchise refund rules through the same provider (task 54). The
 * ledger itself is written
 * only by the posting functions (ledger-writes.ts), which later finance
 * features (invoices, payments) call in their own transactions. It uses the
 * API's database clients from DatabaseModule (global).
 */
@Module({})
export class FinanceModule {
  static forRoot(options: FinanceModuleOptions): DynamicModule {
    return {
      module: FinanceModule,
      controllers: [
        LedgerController,
        FeesController,
        AwardsController,
        InvoicesController,
        CheckoutController,
        PaymentWebhooksController,
        ReconciliationController,
        StatementFilesController,
        RefundsController,
        RefundRulesController,
        RoyaltyRulesController,
        ReportsController,
        StudentFeesController,
        FranchiseHqViewController,
      ],
      providers: [
        { provide: ACCOUNTING_EXPORT, useValue: options.accountingExport },
        { provide: PAYMENT_PROVIDER, useValue: options.paymentProvider },
        {
          provide: WEBHOOK_DEPS,
          inject: [API_DATABASE],
          useFactory: (api: DatabaseClients): WebhookDeps => {
            const now = options.now ?? (() => new Date());
            return {
              db: api.writer,
              provider: options.paymentProvider,
              counters: options.counters,
              ratePerMinute: options.webhookRatePerMinute,
              refusals: new WebhookRefusalAudit(api.writer, options.counters, now),
              now,
            };
          },
        },
        { provide: FINANCE_KEY_STORE, useValue: options.keyStore },
        { provide: FINANCE_CLOCK, useValue: options.now ?? (() => new Date()) },
        { provide: DEPOSIT_FACTS, useValue: options.depositFacts ?? null },
        { provide: RECONCILIATION_FILE_STORAGE, useValue: options.fileStorage },
        { provide: STATEMENT_PARSER, useValue: options.statementParser },
        { provide: RECONCILIATION_ALERT_SINK, useValue: options.alert ?? loggingAlertSink() },
      ],
      exports: [ACCOUNTING_EXPORT],
    };
  }
}
