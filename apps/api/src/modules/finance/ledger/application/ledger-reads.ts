import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type {
  AccountingPeriod,
  JournalEntry,
  JournalEntrySummary,
  LedgerAccount,
  ListAccountingPeriodsQuery,
  ListJournalEntriesQuery,
  ListLedgerAccountsQuery,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type Principal,
  type RequestAuthorization,
  type TransactionContext,
} from '../../../../platform/index.js';

// The ledger read routes' queries (Milestone 1 task 17; database design D3,
// D6, D19). Every read runs under row-level security in the caller's own
// tenant scope (never all-tenant scope) and also filters on the route's
// tenant explicitly; a book outside the scope reads nothing, and the
// policy guard has already answered 404 for it (TEN-01). Amounts leave the
// database as text and are never turned into JavaScript numbers (D5).
// Every read runs with a short statement timeout, and a list page never
// sums an account's whole history (task 17 review S2): balances come from
// the enforced balance row, or the last closing snapshot plus the lines of
// the periods after it.

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
export class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The signed-in staff member and their server-side tenant scope. */
export interface LedgerCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** The caller as the sign-in and policy guards established it (TEN-01). */
export function ledgerCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): LedgerCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

function context(caller: LedgerCaller): TransactionContext {
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

/** Statement timeout of every ledger read (task 17 review S2). */
export const LEDGER_READ_TIMEOUT_MS = 5_000;

/** PostgreSQL's query_canceled, raised when a statement hits its timeout. */
const STATEMENT_TIMEOUT = '57014';

/**
 * A ledger read cut off by its statement timeout becomes 503
 * `finance.read_timeout`, as the routes document (never the database
 * message); any other error is returned unchanged.
 */
export function ledgerReadFailure(error: unknown): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if ((current as { code?: unknown }).code === STATEMENT_TIMEOUT) {
      return new ServiceUnavailableException({ code: 'finance.read_timeout' });
    }
    current = current.cause;
  }
  return error;
}

async function read<T>(
  db: Database,
  caller: LedgerCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  try {
    return await withTransactionContext(db, context(caller), work, {
      statementTimeoutMs: LEDGER_READ_TIMEOUT_MS,
    });
  } catch (error) {
    throw ledgerReadFailure(error);
  }
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

interface AccountRow extends Record<string, unknown> {
  id: string;
  code: string;
  name: string;
  type: LedgerAccount['type'];
  currency: string;
  holder_type: LedgerAccount['holderType'];
  holder_id: string | null;
  normal_side: LedgerAccount['normalSide'];
  enforce_balance: boolean;
  status: LedgerAccount['status'];
  balance_minor?: string;
  created_at_ms: number;
}

const ACCOUNT_FIELDS = sql`a.id::text, a.code, a.name, a.type, a.currency, a.holder_type,
  a.holder_id::text, a.normal_side, a.enforce_balance, a.status,
  (extract(epoch FROM a.created_at) * 1000)::float8 AS created_at_ms`;

/** The single-account route may sum the account's full history (one account, under the timeout). */
const ACCOUNT_COLUMNS_FULL_SUM = sql`${ACCOUNT_FIELDS},
  coalesce((SELECT sum(l.amount_minor) FROM finance.journal_lines l
             WHERE l.tenant_id = a.tenant_id AND l.account_id = a.id), 0)::text AS balance_minor`;

/**
 * Balances of a page of accounts without reading their whole history:
 * an enforce_balance account's posted balance (kept on its normal side, so
 * a credit-normal one is negated into + debit / - credit); any other
 * account's closing balance at the book's latest closed period plus the
 * lines of the periods after it. Closed time never changes (no posting on
 * or before a closed period's end), so the sum is exact.
 */
async function pageBalances(
  tx: ContextTransaction,
  tenantId: string,
  accounts: readonly AccountRow[],
): Promise<Map<string, string>> {
  const ids = accounts.map((account) => account.id);
  if (ids.length === 0) return new Map();
  const result = await tx.execute<{ account_id: string; balance_minor: string }>(
    sql`WITH last_close AS (
          SELECT p.id, p.period_end FROM finance.accounting_periods p
           WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'closed'
           ORDER BY p.period_end DESC LIMIT 1),
        later_periods AS (
          SELECT p.id FROM finance.accounting_periods p
           WHERE p.tenant_id = ${tenantId}::uuid
             AND p.period_start > coalesce((SELECT c.period_end FROM last_close c), DATE '1999-12-31')),
        recent AS (
          SELECT l.account_id, sum(l.amount_minor) AS total
            FROM finance.journal_entries e
            JOIN finance.journal_lines l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
           WHERE e.tenant_id = ${tenantId}::uuid
             AND e.period_id IN (SELECT lp.id FROM later_periods lp)
             AND l.account_id = ANY (${sql.param(ids)}::uuid[])
           GROUP BY l.account_id)
        SELECT a.id::text AS account_id,
               CASE WHEN a.enforce_balance THEN
                      (CASE WHEN a.normal_side = 'debit' THEN b.posted_minor ELSE -b.posted_minor END)::text
                    ELSE (coalesce(s.closing_minor, 0) + coalesce(r.total, 0))::text
               END AS balance_minor
          FROM finance.ledger_accounts a
          LEFT JOIN finance.account_balances b
            ON b.tenant_id = a.tenant_id AND b.account_id = a.id
          LEFT JOIN finance.account_balance_snapshots s
            ON s.tenant_id = a.tenant_id AND s.account_id = a.id
           AND s.period_id = (SELECT c.id FROM last_close c)
          LEFT JOIN recent r ON r.account_id = a.id
         WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ANY (${sql.param(ids)}::uuid[])`,
  );
  return new Map(result.rows.map((row) => [row.account_id, row.balance_minor]));
}

function toAccount(row: AccountRow): LedgerAccount {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    currency: row.currency,
    holderType: row.holder_type,
    holderId: row.holder_id,
    normalSide: row.normal_side,
    enforceBalance: row.enforce_balance,
    status: row.status,
    balance: { amountMinor: row.balance_minor ?? '0', currency: row.currency },
    createdAt: iso(row.created_at_ms),
  };
}

/** A page of the book's accounts in id order (read `limit + 1` rows for the next cursor). */
export function listLedgerAccounts(
  db: Database,
  caller: LedgerCaller,
  tenantId: string,
  query: ListLedgerAccountsQuery & { readonly afterId?: string },
): Promise<LedgerAccount[]> {
  return read(db, caller, async (tx) => {
    const result = await tx.execute<AccountRow>(
      sql`SELECT ${ACCOUNT_FIELDS} FROM finance.ledger_accounts a
           WHERE a.tenant_id = ${tenantId}::uuid
             ${query.currency === undefined ? sql`` : sql`AND a.currency = ${query.currency}`}
             ${query.afterId === undefined ? sql`` : sql`AND a.id > ${query.afterId}::uuid`}
           ORDER BY a.id
           LIMIT ${query.limit + 1}`,
    );
    const balances = await pageBalances(tx, tenantId, result.rows);
    return result.rows.map((row) => toAccount({ ...row, balance_minor: balances.get(row.id) }));
  });
}

/** One account of the book with its balance; 404 when the book has no such account. */
export async function readLedgerAccount(
  db: Database,
  caller: LedgerCaller,
  tenantId: string,
  accountId: string,
): Promise<LedgerAccount> {
  const row = await read(db, caller, async (tx) => {
    const result = await tx.execute<AccountRow>(
      sql`SELECT ${ACCOUNT_COLUMNS_FULL_SUM} FROM finance.ledger_accounts a
           WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${accountId}::uuid`,
    );
    return result.rows[0];
  });
  if (row === undefined) throw new NotFoundException();
  return toAccount(row);
}

interface EntryRow extends Record<string, unknown> {
  id: string;
  period_id: string;
  effective_on: string;
  recorded_at_ms: number;
  kind: JournalEntrySummary['kind'];
  description: string | null;
  reason_code: string | null;
  source_module: string | null;
  source_type: string | null;
  source_id: string | null;
  reverses_entry_id: string | null;
  posted_by_type: JournalEntrySummary['postedByType'];
}

const ENTRY_COLUMNS = sql`e.id::text, e.period_id::text,
  to_char(e.effective_on, 'YYYY-MM-DD') AS effective_on,
  (extract(epoch FROM e.recorded_at) * 1000)::float8 AS recorded_at_ms, e.kind, e.description,
  e.reason_code, e.source_module, e.source_type, e.source_id::text,
  e.reverses_entry_id::text, e.posted_by_type`;

function toEntrySummary(row: EntryRow): JournalEntrySummary {
  return {
    id: row.id,
    periodId: row.period_id,
    effectiveOn: row.effective_on,
    recordedAt: iso(row.recorded_at_ms),
    kind: row.kind,
    description: row.description,
    reasonCode: row.reason_code,
    source:
      row.source_module !== null && row.source_type !== null && row.source_id !== null
        ? { module: row.source_module, type: row.source_type, id: row.source_id }
        : null,
    reversesEntryId: row.reverses_entry_id,
    postedByType: row.posted_by_type,
  };
}

/** A page of the book's journal entries in id order. */
export function listJournalEntries(
  db: Database,
  caller: LedgerCaller,
  tenantId: string,
  query: ListJournalEntriesQuery & { readonly afterId?: string },
): Promise<JournalEntrySummary[]> {
  return read(db, caller, async (tx) => {
    const result = await tx.execute<EntryRow>(
      sql`SELECT ${ENTRY_COLUMNS} FROM finance.journal_entries e
           WHERE e.tenant_id = ${tenantId}::uuid
             ${query.periodId === undefined ? sql`` : sql`AND e.period_id = ${query.periodId}::uuid`}
             ${query.afterId === undefined ? sql`` : sql`AND e.id > ${query.afterId}::uuid`}
           ORDER BY e.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows.map(toEntrySummary);
  });
}

interface LineRow extends Record<string, unknown> {
  line_no: number;
  account_id: string;
  currency: string;
  amount_minor: string;
  memo_code: string | null;
}

/** One journal entry of the book with its lines; 404 when the book has no such entry. */
export async function readJournalEntry(
  db: Database,
  caller: LedgerCaller,
  tenantId: string,
  entryId: string,
): Promise<JournalEntry> {
  const found = await read(db, caller, async (tx) => {
    const entries = await tx.execute<EntryRow>(
      sql`SELECT ${ENTRY_COLUMNS} FROM finance.journal_entries e
           WHERE e.tenant_id = ${tenantId}::uuid AND e.id = ${entryId}::uuid`,
    );
    const entry = entries.rows[0];
    if (entry === undefined) return undefined;
    const lines = await tx.execute<LineRow>(
      sql`SELECT l.line_no, l.account_id::text, l.currency, l.amount_minor::text AS amount_minor,
                 l.memo_code
            FROM finance.journal_lines l
           WHERE l.tenant_id = ${tenantId}::uuid AND l.entry_id = ${entryId}::uuid
           ORDER BY l.line_no`,
    );
    return { entry, lines: lines.rows };
  });
  if (found === undefined) throw new NotFoundException();
  return {
    ...toEntrySummary(found.entry),
    lines: found.lines.map((line) => ({
      lineNo: line.line_no,
      accountId: line.account_id,
      amount: { amountMinor: line.amount_minor, currency: line.currency },
      memoCode: line.memo_code,
    })),
  };
}

interface PeriodRow extends Record<string, unknown> {
  id: string;
  period_start: string;
  period_end: string;
  status: AccountingPeriod['status'];
  closed_at_ms: number | null;
}

/** A page of the book's accounting periods in id order. */
export function listAccountingPeriods(
  db: Database,
  caller: LedgerCaller,
  tenantId: string,
  query: ListAccountingPeriodsQuery & { readonly afterId?: string },
): Promise<AccountingPeriod[]> {
  return read(db, caller, async (tx) => {
    const result = await tx.execute<PeriodRow>(
      sql`SELECT p.id::text, to_char(p.period_start, 'YYYY-MM-DD') AS period_start,
                 to_char(p.period_end, 'YYYY-MM-DD') AS period_end, p.status,
                 (extract(epoch FROM p.closed_at) * 1000)::float8 AS closed_at_ms
            FROM finance.accounting_periods p
           WHERE p.tenant_id = ${tenantId}::uuid
             ${query.afterId === undefined ? sql`` : sql`AND p.id > ${query.afterId}::uuid`}
           ORDER BY p.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      status: row.status,
      closedAt: row.closed_at_ms === null ? null : iso(row.closed_at_ms),
    }));
  });
}
