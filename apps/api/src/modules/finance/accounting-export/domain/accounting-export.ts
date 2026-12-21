// The AccountingExport port (FINF-06; Milestone 1 task 17; milestone list
// Decisions 17; AGENTS.md section 4: every outside company sits behind one
// interface with a fake until the real one is chosen). Finance chooses the
// accounting system before Phase 2 settlements; until then the in-memory
// CSV fake stands in, refused outside development and test.
//
// A batch carries posted journal lines only (the ledger is the source of
// truth), in minor units with their currency and the account's code: IDs,
// codes and integers, never personal data or free text.

/** One posted journal line to export. */
export interface AccountingExportLine {
  readonly entryId: string;
  /** The accounting date, `YYYY-MM-DD`. */
  readonly effectiveOn: string;
  /** The journal entry kind, for example `invoice` or `reversal`. */
  readonly kind: string;
  readonly lineNo: number;
  /** The chart-of-accounts code of the line's account. */
  readonly accountCode: string;
  readonly currency: string;
  /** Minor units, + debit, - credit (D5): never a JavaScript number. */
  readonly amountMinor: bigint;
}

/** The lines of one book and period, in entry and line order. */
export interface AccountingExportBatch {
  readonly tenantId: string;
  readonly periodId: string;
  readonly lines: readonly AccountingExportLine[];
}

/** What the accounting system acknowledged. */
export interface AccountingExportReceipt {
  readonly provider: string;
  /** The provider's reference for the export. */
  readonly reference: string;
  readonly lineCount: number;
  /** SHA-256 (hex) of the exported content, for reconciliation. */
  readonly sha256: string;
}

/** Hands a batch of posted journal lines to the accounting system. */
export interface AccountingExport {
  readonly provider: string;
  exportJournal(batch: AccountingExportBatch): Promise<AccountingExportReceipt>;
}

/** Fixed refusal codes of an accounting export. */
export type AccountingExportErrorCode =
  | 'finance.accounting_export_not_configured'
  | 'finance.accounting_export_outside_development'
  | 'finance.accounting_export_line_invalid';

/** A refused export; the code is fixed and carries no value. */
export class AccountingExportError extends Error {
  override readonly name = 'AccountingExportError';

  constructor(readonly code: AccountingExportErrorCode) {
    super(code);
  }
}

/** The export while no accounting system is chosen: every call is refused. */
export class UnconfiguredAccountingExport implements AccountingExport {
  readonly provider = 'none' as const;

  exportJournal(): Promise<AccountingExportReceipt> {
    return Promise.reject(new AccountingExportError('finance.accounting_export_not_configured'));
  }
}
