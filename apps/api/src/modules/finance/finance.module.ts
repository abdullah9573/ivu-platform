import { Module, type DynamicModule } from '@nestjs/common';
import type { AccountingExport } from './accounting-export/domain/accounting-export.js';
import type { PersonalDataKeyStore } from '../../platform/index.js';
import { AwardsController } from './awards/api/awards.controller.js';
import { FeesController } from './fees/api/fees.controller.js';
import {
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
import { API_DATABASE, type CounterStore, type DatabaseClients } from '../../platform/index.js';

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
}

/**
 * The finance module (Milestone 1 tasks 17, 18 and 31): the ledger read
 * routes for finance roles, the AccountingExport port, the fee schedule,
 * student award, invoice and credit-note routes (task 18), and the
 * student's hosted checkout with the signed payment webhook behind the
 * PaymentProvider port (task 31). The ledger itself is written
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
      ],
      exports: [ACCOUNTING_EXPORT],
    };
  }
}
