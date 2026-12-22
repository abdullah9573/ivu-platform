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
}

/**
 * The finance module (Milestone 1 tasks 17 and 18): the ledger read routes
 * for finance roles, the AccountingExport port, and the fee schedule,
 * student award, invoice and credit-note routes (task 18). The ledger itself is written
 * only by the posting functions (ledger-writes.ts), which later finance
 * features (invoices, payments) call in their own transactions. It uses the
 * API's database clients from DatabaseModule (global).
 */
@Module({})
export class FinanceModule {
  static forRoot(options: FinanceModuleOptions): DynamicModule {
    return {
      module: FinanceModule,
      controllers: [LedgerController, FeesController, AwardsController, InvoicesController],
      providers: [
        { provide: ACCOUNTING_EXPORT, useValue: options.accountingExport },
        { provide: FINANCE_KEY_STORE, useValue: options.keyStore },
        { provide: FINANCE_CLOCK, useValue: options.now ?? (() => new Date()) },
      ],
      exports: [ACCOUNTING_EXPORT],
    };
  }
}
