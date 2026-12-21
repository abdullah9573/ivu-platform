import { LedgerError } from './ledger-error.js';
import { MAX_LINE_AMOUNT, requireCurrency, requireMinorUnits } from './money.js';

// The rules of one journal entry, checked before the database is asked
// (database design D6; Milestone 1 task 17). The database holds every rule
// again for any caller (finance.write_journal_entry() and the deferred
// balance trigger); checking here first gives a clear refusal and keeps a
// bad request from opening a transaction's locks.

/** What a journal entry records (data model 2.11); `reversal` comes only from a reversal. */
export const JOURNAL_ENTRY_KINDS = [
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
] as const;

/** A journal entry kind. */
export type JournalEntryKind = (typeof JOURNAL_ENTRY_KINDS)[number];

/** A kind a posting may name (a reversal goes through reverseJournalEntry). */
export type PostingKind = Exclude<JournalEntryKind, 'reversal'>;

/** One line: + debit, - credit, in the account's own currency. */
export interface JournalLineInput {
  readonly accountId: string;
  readonly currency: string;
  /** Minor units as a bigint; a number is refused (D5). */
  readonly amountMinor: bigint;
  /** An optional code such as `tuition`; never free text. */
  readonly memoCode?: string | null;
}

/** What the source module records; a loose reference it has validated (D9). */
export interface JournalEntrySource {
  readonly module: string;
  readonly type: string;
  readonly id: string;
}

/** One posting request. */
export interface PostJournalEntryInput {
  /** The book: a tenant in the caller's scope. */
  readonly tenantId: string;
  /** The caller's retry key (FINF-04): the same key returns the same entry. */
  readonly idempotencyKey: string;
  /** The accounting date, `YYYY-MM-DD`, inside an open period. */
  readonly effectiveOn: string;
  readonly kind: PostingKind;
  /** A short label for finance staff; never personal data. */
  readonly description?: string | null;
  readonly source?: JournalEntrySource | null;
  readonly lines: readonly JournalLineInput[];
}

/** One reversal request: the original's lines, negated, in an open period. */
export interface ReverseJournalEntryInput {
  readonly tenantId: string;
  readonly entryId: string;
  readonly idempotencyKey: string;
  readonly effectiveOn: string;
  /** Why the entry is reversed, a code such as `refund_in_provider` (Q-8). */
  readonly reasonCode: string;
}

/** The posted (or replayed) entry. */
export interface PostedEntry {
  readonly entryId: string;
  /** True when the key had already posted this request: nothing new was written. */
  readonly replayed: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[A-Za-z0-9_.:-]{8,128}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A code: lower case, digits and `_ . : -`, as the database checks. */
export const LEDGER_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;
/** A reason code (database `reason_code`). */
export const REASON_CODE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const SOURCE_MODULE = /^[a-z][a-z0-9_]{0,31}$/;
const SOURCE_TYPE = /^[a-z][a-z0-9_.]{0,63}$/;
// No control characters (the database check).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const POSTING_KINDS = new Set<string>(JOURNAL_ENTRY_KINDS.filter((kind) => kind !== 'reversal'));
/** Lines per entry (the database bound). */
export const MAX_LINES = 500;

/** Checks an idempotency key; throws LedgerError('finance.key_invalid'). */
export function requireKey(value: unknown): string {
  if (typeof value !== 'string' || !KEY.test(value)) throw new LedgerError('finance.key_invalid');
  return value;
}

/** Checks a civil date `YYYY-MM-DD` between 2000 and 2199; throws LedgerError('finance.date_invalid'). */
export function requireDate(value: unknown): string {
  const match = typeof value === 'string' ? DATE.exec(value) : null;
  if (match === null) throw new LedgerError('finance.date_invalid');
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 2000 ||
    year > 2199 ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new LedgerError('finance.date_invalid');
  }
  return value as string;
}

/** Checks a UUID; throws the given refusal. */
export function requireId(
  value: unknown,
  code: 'finance.lines_invalid' | 'finance.entry_not_found',
) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new LedgerError(code);
  return value;
}

/**
 * Checks a posting request (D5, D6): a known kind, a key, a date, 2 to 500
 * lines, each with an account, a currency and a non-zero bigint amount
 * within the line bound, and the lines balanced per currency. Throws
 * LedgerError with the first rule broken.
 */
export function checkPosting(input: PostJournalEntryInput): void {
  if (!POSTING_KINDS.has(input.kind)) throw new LedgerError('finance.kind_invalid');
  requireKey(input.idempotencyKey);
  requireDate(input.effectiveOn);
  if (
    input.description !== undefined &&
    input.description !== null &&
    (input.description.length < 1 ||
      input.description.length > 500 ||
      CONTROL.test(input.description))
  ) {
    throw new LedgerError('finance.entry_invalid');
  }
  if (input.source !== undefined && input.source !== null) {
    if (
      !SOURCE_MODULE.test(input.source.module) ||
      !SOURCE_TYPE.test(input.source.type) ||
      !UUID.test(input.source.id)
    ) {
      throw new LedgerError('finance.entry_invalid');
    }
  }
  if (input.lines.length < 2 || input.lines.length > MAX_LINES) {
    throw new LedgerError('finance.entry_too_short');
  }
  const totals = new Map<string, bigint>();
  for (const line of input.lines) {
    const amount = requireMinorUnits(line.amountMinor);
    const currency = requireCurrency(line.currency);
    requireId(line.accountId, 'finance.lines_invalid');
    if (amount === 0n || amount > MAX_LINE_AMOUNT || amount < -MAX_LINE_AMOUNT) {
      throw new LedgerError('finance.amount_invalid');
    }
    if (line.memoCode !== undefined && line.memoCode !== null && !LEDGER_CODE.test(line.memoCode)) {
      throw new LedgerError('finance.lines_invalid');
    }
    totals.set(currency, (totals.get(currency) ?? 0n) + amount);
  }
  for (const total of totals.values()) {
    if (total !== 0n) throw new LedgerError('finance.entry_unbalanced');
  }
}

/** Checks a reversal request; throws LedgerError with the first rule broken. */
export function checkReversal(input: ReverseJournalEntryInput): void {
  requireId(input.entryId, 'finance.entry_not_found');
  requireKey(input.idempotencyKey);
  requireDate(input.effectiveOn);
  if (typeof input.reasonCode !== 'string' || !REASON_CODE.test(input.reasonCode)) {
    throw new LedgerError('finance.reason_invalid');
  }
}
