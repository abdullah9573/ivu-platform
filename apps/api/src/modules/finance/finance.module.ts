import { Module, type DynamicModule } from '@nestjs/common';
import type { AccountingExport } from './accounting-export/domain/accounting-export.js';
import { LedgerController } from './ledger/api/ledger.controller.js';

/** Injection token of the process's AccountingExport (FINF-06). */
export const ACCOUNTING_EXPORT = Symbol('ACCOUNTING_EXPORT');

/** Options of the finance module. */
export interface FinanceModuleOptions {
  /** The accounting export of this environment (createAccountingExport). */
  readonly accountingExport: AccountingExport;
}

/**
 * The finance module (Milestone 1 task 17): the ledger read routes for
 * finance roles and the AccountingExport port. The ledger itself is written
 * only by the posting functions (ledger-writes.ts), which later finance
 * features (invoices, payments) call in their own transactions. It uses the
 * API's database clients from DatabaseModule (global).
 */
@Module({})
export class FinanceModule {
  static forRoot(options: FinanceModuleOptions): DynamicModule {
    return {
      module: FinanceModule,
      controllers: [LedgerController],
      providers: [{ provide: ACCOUNTING_EXPORT, useValue: options.accountingExport }],
      exports: [ACCOUNTING_EXPORT],
    };
  }
}
