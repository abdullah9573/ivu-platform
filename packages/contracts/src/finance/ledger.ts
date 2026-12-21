import * as z from 'zod';
import { CurrencyCodeSchema, MoneySchema } from '../common/money.js';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The ledger read API (Milestone 1 task 17; database design D6; data model
// 2.11; CMS-FIN-02). Finance roles read the book of a tenant in their
// subtree; nothing here writes: postings come only from the finance domain
// services (invoices, payments) through the posting function. Amounts are
// minor units as strings of digits plus a currency (common/money.ts).
// Signs follow the ledger: + debit, - credit.

const UUID = z.uuid();

/** Path of the ledger routes of one book. */
export const LedgerTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of the routes on one ledger account. */
export const LedgerAccountParamsSchema = z.strictObject({ tenantId: UUID, accountId: UUID });
/** Path of the routes on one journal entry. */
export const JournalEntryParamsSchema = z.strictObject({ tenantId: UUID, entryId: UUID });

/** Account types (data model 2.11). */
export const LedgerAccountTypeSchema = z.enum([
  'asset',
  'liability',
  'income',
  'expense',
  'equity',
]);

/** A ledger account with its posted balance. */
export const LedgerAccountSchema = z.strictObject({
  id: UUID,
  code: z.string(),
  name: z.string(),
  type: LedgerAccountTypeSchema,
  /** Fixed for the account's life (D6). */
  currency: CurrencyCodeSchema,
  holderType: z.enum(['none', 'student', 'tenant', 'provider']),
  holderId: UUID.nullable(),
  normalSide: z.enum(['debit', 'credit']),
  /** True when the account may never go negative on its normal side. */
  enforceBalance: z.boolean(),
  status: z.enum(['active', 'closed']),
  /** Sum of every posted line (+ debit, - credit) in the account's currency. */
  balance: MoneySchema,
  createdAt: z.iso.datetime(),
});

/** Query of GET .../ledger/accounts. */
export const ListLedgerAccountsQuerySchema = PageQuerySchema.extend({
  currency: CurrencyCodeSchema.optional(),
});

/** A page of ledger accounts. */
export const LedgerAccountPageSchema = pageSchema(LedgerAccountSchema);

/** Journal entry kinds (data model 2.11). */
export const JournalEntryKindSchema = z.enum([
  'invoice',
  'payment',
  'allocation',
  'refund',
  'dispute',
  'credit_note',
  'revenue_recognition',
  'settlement',
  'fx',
  'payout',
  'adjustment',
  'reversal',
]);

/** A journal entry without its lines (list item). */
export const JournalEntrySummarySchema = z.strictObject({
  id: UUID,
  periodId: UUID,
  /** The accounting date in the book's time zone. */
  effectiveOn: z.iso.date(),
  /** When the entry was written. */
  recordedAt: z.iso.datetime(),
  kind: JournalEntryKindSchema,
  description: z.string().nullable(),
  /** Why a reversal was posted; null for other entries. */
  reasonCode: z.string().nullable(),
  /** What the entry records (module, type and id), or null. */
  source: z.strictObject({ module: z.string(), type: z.string(), id: UUID }).nullable(),
  /** The entry this one reverses, for a reversal. */
  reversesEntryId: UUID.nullable(),
  postedByType: z.enum(['person', 'service', 'system']),
});

/** One journal line. */
export const JournalLineSchema = z.strictObject({
  lineNo: z.int().min(1),
  accountId: UUID,
  /** + debit, - credit. */
  amount: MoneySchema,
  memoCode: z.string().nullable(),
});

/** A journal entry with its lines. */
export const JournalEntrySchema = JournalEntrySummarySchema.extend({
  lines: z.array(JournalLineSchema).min(2).max(500),
});

/** Query of GET .../ledger/journal-entries. */
export const ListJournalEntriesQuerySchema = PageQuerySchema.extend({
  periodId: UUID.optional(),
});

/** A page of journal entries (newest last, in id order). */
export const JournalEntryPageSchema = pageSchema(JournalEntrySummarySchema);

/** An accounting period. */
export const AccountingPeriodSchema = z.strictObject({
  id: UUID,
  periodStart: z.iso.date(),
  /** The last day of the period (included). */
  periodEnd: z.iso.date(),
  status: z.enum(['open', 'closing', 'closed']),
  closedAt: z.iso.datetime().nullable(),
});

/** Query of GET .../ledger/periods. */
export const ListAccountingPeriodsQuerySchema = PageQuerySchema;

/** A page of accounting periods. */
export const AccountingPeriodPageSchema = pageSchema(AccountingPeriodSchema);

/** A ledger account. */
export type LedgerAccount = z.infer<typeof LedgerAccountSchema>;
/** A page of ledger accounts. */
export type LedgerAccountPage = z.infer<typeof LedgerAccountPageSchema>;
/** Query of GET .../ledger/accounts. */
export type ListLedgerAccountsQuery = z.infer<typeof ListLedgerAccountsQuerySchema>;
/** A journal entry without its lines. */
export type JournalEntrySummary = z.infer<typeof JournalEntrySummarySchema>;
/** A journal line. */
export type JournalLine = z.infer<typeof JournalLineSchema>;
/** A journal entry with its lines. */
export type JournalEntry = z.infer<typeof JournalEntrySchema>;
/** A page of journal entries. */
export type JournalEntryPage = z.infer<typeof JournalEntryPageSchema>;
/** Query of GET .../ledger/journal-entries. */
export type ListJournalEntriesQuery = z.infer<typeof ListJournalEntriesQuerySchema>;
/** An accounting period. */
export type AccountingPeriod = z.infer<typeof AccountingPeriodSchema>;
/** A page of accounting periods. */
export type AccountingPeriodPage = z.infer<typeof AccountingPeriodPageSchema>;
/** Query of GET .../ledger/periods. */
export type ListAccountingPeriodsQuery = z.infer<typeof ListAccountingPeriodsQuerySchema>;
