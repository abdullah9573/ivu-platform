import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
import {
  createNetworkTenant,
  failureOf,
  seedTestCountry,
} from '../../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import {
  allocateDocumentNumber,
  openAccountingPeriod,
  openLedgerAccount,
  postJournalEntry,
  reverseJournalEntry,
  setAccountingPeriodStatus,
} from './application/ledger-writes.js';
import {
  LEDGER_READ_TIMEOUT_MS,
  listLedgerAccounts,
  readLedgerAccount,
} from './application/ledger-reads.js';
import type { PostJournalEntryInput } from './domain/journal-entry.js';

// The ledger's money rules against the real database (Milestone 1 task 17
// "Done when"; database design D5, D6, D8, D13; AGENTS.md section 4 "Money
// is exact", "Retries are safe", "Tenant walls"; CMS-FIN-02, FINF-04). The
// rules are checked twice: through the posting functions (what finance code
// calls), and directly against the tables as the ledger owner, so the
// database walls hold even when a function's own checks are skipped.
// scratch_ledger is used only by this file. Amounts are fake.

const DB = 'scratch_ledger';
/** The fake test currencies: XTS from the test fixtures and a second one made here. */
const XTS = 'XTS';
const XTT = 'XTT';

interface Book {
  readonly tenantId: string;
  readonly cash: string;
  readonly revenue: string;
  readonly usdCash: string;
  readonly usdRevenue: string;
  /** A credit-normal account that must never go below zero (student credit). */
  readonly credit: string;
  readonly january: string;
  /** 2026-02-01 to 2026-12-31: periods follow each other without gaps. */
  readonly rest: string;
}

describe('ledger core (M1-17, D6)', () => {
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let owner: pg.Client;
  let bookA: Book;
  let bookB: Book;
  let personA: string;

  function staff(tenantId: string, personId = personA): TransactionContext {
    return { tenantIds: [tenantId], personId, scopeAll: false };
  }

  function inBook<T>(book: Book, work: (tx: ContextTransaction) => Promise<T>): Promise<T> {
    return withTransactionContext(api.writer, staff(book.tenantId), work);
  }

  function key(): string {
    return `test-${randomUUID()}`;
  }

  function adjustment(
    book: Book,
    amount: bigint,
    overrides: Partial<PostJournalEntryInput> = {},
  ): PostJournalEntryInput {
    return {
      tenantId: book.tenantId,
      idempotencyKey: key(),
      effectiveOn: '2026-12-15',
      kind: 'adjustment',
      lines: [
        { accountId: book.cash, currency: XTS, amountMinor: amount },
        { accountId: book.revenue, currency: XTS, amountMinor: -amount },
      ],
      ...overrides,
    };
  }

  /**
   * Runs `work` as the ledger owner role in one transaction scoped to the
   * book (test-only: this skips the posting function's own checks, so only
   * the table walls stand). Returns the error of the commit, if any.
   */
  async function asLedgerOwner(
    tenantId: string,
    work: (client: pg.Client) => Promise<void>,
  ): Promise<{ code?: string; message: string } | undefined> {
    const client = await connect('app_migrator', DB);
    try {
      await client.query('BEGIN');
      await client.query('SET ROLE fn_finance_ledger');
      await client.query(`SELECT set_config('app.tenant_ids', $1, true)`, [`{${tenantId}}`]);
      try {
        await work(client);
        await client.query('COMMIT');
        return undefined;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        const failure = error as { code?: string; message: string };
        return { code: failure.code, message: failure.message };
      }
    } finally {
      await client.end();
    }
  }

  async function lineSum(book: Book, accountId: string): Promise<bigint> {
    return inBook(book, async (tx) => {
      const result = await tx.execute<{ total: string }>(
        sql`SELECT coalesce(sum(l.amount_minor), 0)::text AS total FROM finance.journal_lines l
             WHERE l.tenant_id = ${book.tenantId}::uuid AND l.account_id = ${accountId}::uuid`,
      );
      return BigInt(result.rows[0]!.total);
    });
  }

  async function openBook(tenantId: string): Promise<Book> {
    return withTransactionContext(api.writer, staff(tenantId), async (tx) => {
      const account = (
        code: string,
        type: 'asset' | 'income' | 'liability',
        currency: string,
        normalSide: 'debit' | 'credit',
        enforceBalance = false,
      ) =>
        openLedgerAccount(tx, {
          tenantId,
          code,
          name: `Example ${code}`,
          type,
          currency,
          normalSide,
          enforceBalance,
        });
      return {
        tenantId,
        cash: await account('cash', 'asset', XTS, 'debit'),
        revenue: await account('tuition_revenue', 'income', XTS, 'credit'),
        usdCash: await account('cash', 'asset', XTT, 'debit'),
        usdRevenue: await account('tuition_revenue', 'income', XTT, 'credit'),
        credit: await account('student_credit', 'liability', XTS, 'credit', true),
        january: await openAccountingPeriod(tx, {
          tenantId,
          periodStart: '2026-01-01',
          periodEnd: '2026-01-31',
        }),
        rest: await openAccountingPeriod(tx, {
          tenantId,
          periodStart: '2026-02-01',
          periodEnd: '2026-12-31',
        }),
      };
    });
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    const sync = await connect('app_refdata_sync', DB);
    await sync.query(
      `INSERT INTO ref.currencies (code, name, minor_unit_exponent)
       VALUES ('XTT', 'Second test currency', 2) ON CONFLICT DO NOTHING`,
    );
    await sync.end();
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    owner = await connect('app_migrator', DB);
    personA = randomUUID();
    const tenantA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    const tenantB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    bookA = await openBook(tenantA);
    bookB = await openBook(tenantB);
    // Test-only owner policies in this scratch copy, so the append-only
    // triggers can be reached by the table owner (FORCE RLS binds it too).
    await owner.query(`
      CREATE POLICY test_owner_select ON finance.journal_lines FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_update ON finance.journal_lines FOR UPDATE TO app_migrator
        USING (true) WITH CHECK (true);
      CREATE POLICY test_owner_delete ON finance.journal_lines FOR DELETE TO app_migrator
        USING (true);
      CREATE POLICY test_owner_select ON finance.journal_entries FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_update ON finance.journal_entries FOR UPDATE TO app_migrator
        USING (true) WITH CHECK (true);`);
  });

  afterAll(async () => {
    await owner.end();
    await Promise.all([api.close(), worker.close()]);
  });

  describe('balanced per currency', () => {
    it('refuses an unbalanced entry through the posting function', async () => {
      const failure = await failureOf(
        inBook(bookA, (tx) =>
          tx.execute(
            sql`SELECT * FROM finance.post_journal_entry(
                  ${bookA.tenantId}::uuid, ${key()}, '2026-12-15'::date, 'adjustment', NULL,
                  NULL, NULL, NULL,
                  ${sql.param([bookA.cash, bookA.revenue])}::uuid[],
                  ${sql.param([XTS, XTS])}::text[],
                  ${sql.param(['1000', '-999'])}::bigint[], NULL, NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.entry_unbalanced');
    });

    it('refuses an entry balanced in total but not per currency', async () => {
      const failure = await failureOf(
        inBook(bookA, (tx) =>
          tx.execute(
            sql`SELECT * FROM finance.post_journal_entry(
                  ${bookA.tenantId}::uuid, ${key()}, '2026-12-15'::date, 'adjustment', NULL,
                  NULL, NULL, NULL,
                  ${sql.param([bookA.cash, bookA.usdRevenue])}::uuid[],
                  ${sql.param([XTS, XTT])}::text[],
                  ${sql.param(['1000', '-1000'])}::bigint[], NULL, NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.entry_unbalanced');
    });

    it('fails an unbalanced entry at commit even when the function is bypassed', async () => {
      const failure = await asLedgerOwner(bookA.tenantId, async (client) => {
        const entry = await client.query<{ id: string }>(
          `INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind,
                                               idempotency_key, request_hash, posted_by_type)
           VALUES ($1, $2, '2026-12-15', 'adjustment', $3, decode(repeat('ab', 32), 'hex'),
                   'system')
           RETURNING id`,
          [bookA.tenantId, bookA.rest, key()],
        );
        await client.query(
          `INSERT INTO finance.journal_lines (tenant_id, entry_id, line_no, account_id, currency,
                                             amount_minor)
           VALUES ($1, $2, 1, $3, 'XTS', 1000), ($1, $2, 2, $4, 'XTS', -1)`,
          [bookA.tenantId, entry.rows[0]!.id, bookA.cash, bookA.revenue],
        );
      });
      expect(failure?.message).toContain('finance.entry_unbalanced');
    });

    it('fails an entry with fewer than two lines at commit', async () => {
      const failure = await asLedgerOwner(bookA.tenantId, async (client) => {
        await client.query(
          `INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind,
                                               idempotency_key, request_hash, posted_by_type)
           VALUES ($1, $2, '2026-12-15', 'adjustment', $3, decode(repeat('ab', 32), 'hex'),
                   'system')`,
          [bookA.tenantId, bookA.rest, key()],
        );
      });
      expect(failure?.message).toContain('finance.entry_too_short');
    });
  });

  it('refuses a line added in a later transaction: a committed entry is sealed', async () => {
    const posted = await inBook(bookA, (tx) => postJournalEntry(tx, adjustment(bookA, 500n)));
    const failure = await asLedgerOwner(bookA.tenantId, async (client) => {
      await client.query(
        `INSERT INTO finance.journal_lines (tenant_id, entry_id, line_no, account_id, currency,
                                           amount_minor)
         VALUES ($1, $2, 3, $3, 'XTS', 1), ($1, $2, 4, $4, 'XTS', -1)`,
        [bookA.tenantId, posted.entryId, bookA.cash, bookA.revenue],
      );
    });
    expect(failure?.message).toContain('finance.entry_sealed');
  });

  describe('money is exact (D5)', () => {
    it('never accepts a floating-point amount, in code or in the database', async () => {
      const lines = [
        { accountId: bookA.cash, currency: XTS, amountMinor: 12.5 as unknown as bigint },
        { accountId: bookA.revenue, currency: XTS, amountMinor: -12.5 as unknown as bigint },
      ];
      await expect(
        inBook(bookA, (tx) => postJournalEntry(tx, adjustment(bookA, 1n, { lines }))),
      ).rejects.toMatchObject({ code: 'finance.amount_not_integer' });

      // bigint[] parameters: a fraction cannot even reach the function.
      const failure = await failureOf(
        inBook(bookA, (tx) =>
          tx.execute(
            sql`SELECT * FROM finance.post_journal_entry(
                  ${bookA.tenantId}::uuid, ${key()}, '2026-12-15'::date, 'adjustment', NULL,
                  NULL, NULL, NULL,
                  ${sql.param([bookA.cash, bookA.revenue])}::uuid[],
                  ${sql.param([XTS, XTS])}::text[],
                  ${sql.param(['12.5', '-12.5'])}::bigint[], NULL, NULL)`,
          ),
        ),
      );
      expect(failure.code).toBe('22P02');
    });

    it('refuses a line whose currency is not its account currency', async () => {
      const failure = await failureOf(
        inBook(bookA, (tx) =>
          tx.execute(
            sql`SELECT * FROM finance.post_journal_entry(
                  ${bookA.tenantId}::uuid, ${key()}, '2026-12-15'::date, 'adjustment', NULL,
                  NULL, NULL, NULL,
                  ${sql.param([bookA.cash, bookA.revenue])}::uuid[],
                  ${sql.param([XTT, XTT])}::text[],
                  ${sql.param(['1000', '-1000'])}::bigint[], NULL, NULL)`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.currency_mismatch');

      // The composite foreign key holds the rule for any writer (D6).
      const direct = await asLedgerOwner(bookA.tenantId, async (client) => {
        const entry = await client.query<{ id: string }>(
          `INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind,
                                               idempotency_key, request_hash, posted_by_type)
           VALUES ($1, $2, '2026-12-15', 'adjustment', $3, decode(repeat('ab', 32), 'hex'),
                   'system')
           RETURNING id`,
          [bookA.tenantId, bookA.rest, key()],
        );
        await client.query(
          `INSERT INTO finance.journal_lines (tenant_id, entry_id, line_no, account_id, currency,
                                             amount_minor)
           VALUES ($1, $2, 1, $3, 'XTT', 1000), ($1, $2, 2, $4, 'XTT', -1000)`,
          [bookA.tenantId, entry.rows[0]!.id, bookA.cash, bookA.revenue],
        );
      });
      expect(direct?.code).toBe('23503');
    });

    it('posts an entry with two currencies when each balances (FX through clearing accounts)', async () => {
      const posted = await inBook(bookA, (tx) =>
        postJournalEntry(tx, {
          ...adjustment(bookA, 1n),
          lines: [
            { accountId: bookA.cash, currency: XTS, amountMinor: 700n },
            { accountId: bookA.revenue, currency: XTS, amountMinor: -700n },
            { accountId: bookA.usdCash, currency: XTT, amountMinor: 3n },
            { accountId: bookA.usdRevenue, currency: XTT, amountMinor: -3n },
          ],
        }),
      );
      expect(posted.replayed).toBe(false);
    });
  });

  describe('accounting periods', () => {
    it('refuses posting into a closed period and outside every period', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Close'),
      );
      await inBook(book, (tx) =>
        postJournalEntry(tx, adjustment(book, 900n, { effectiveOn: '2026-01-10' })),
      );
      await inBook(book, async (tx) => {
        await setAccountingPeriodStatus(tx, {
          tenantId: book.tenantId,
          periodId: book.january,
          status: 'closing',
          reasonCode: 'month_end',
        });
        await setAccountingPeriodStatus(tx, {
          tenantId: book.tenantId,
          periodId: book.january,
          status: 'closed',
          reasonCode: 'month_end',
        });
      });

      await expect(
        inBook(book, (tx) =>
          postJournalEntry(tx, adjustment(book, 1n, { effectiveOn: '2026-01-20' })),
        ),
      ).rejects.toMatchObject({ code: 'finance.period_not_open' });
      await expect(
        inBook(book, (tx) =>
          postJournalEntry(tx, adjustment(book, 1n, { effectiveOn: '2027-03-01' })),
        ),
      ).rejects.toMatchObject({ code: 'finance.period_not_open' });

      // The table wall: an entry naming the closed period is refused too.
      const direct = await asLedgerOwner(book.tenantId, async (client) => {
        await client.query(
          `INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind,
                                               idempotency_key, request_hash, posted_by_type)
           VALUES ($1, $2, '2026-01-20', 'adjustment', $3, decode(repeat('ab', 32), 'hex'),
                   'system')`,
          [book.tenantId, book.january, key()],
        );
      });
      expect(direct?.message).toContain('finance.period_not_open');

      // Closing wrote the closing balances; a closed period never reopens.
      const snapshots = await inBook(
        book,
        async (tx) =>
          (
            await tx.execute<{ account_id: string; closing_minor: string }>(
              sql`SELECT s.account_id::text, s.closing_minor::text FROM finance.account_balance_snapshots s
                 WHERE s.tenant_id = ${book.tenantId}::uuid AND s.period_id = ${book.january}::uuid`,
            )
          ).rows,
      );
      expect(
        Object.fromEntries(snapshots.map((row) => [row.account_id, row.closing_minor])),
      ).toEqual({
        [book.cash]: '900',
        [book.revenue]: '-900',
      });
      await expect(
        inBook(book, (tx) =>
          setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.january,
            status: 'open',
            reasonCode: 'reopen',
          }),
        ),
      ).rejects.toMatchObject({ code: 'finance.period_transition' });
    });

    it('closes a period only after every earlier period, and records each change', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Order'),
      );
      await inBook(book, (tx) =>
        setAccountingPeriodStatus(tx, {
          tenantId: book.tenantId,
          periodId: book.rest,
          status: 'closing',
          reasonCode: 'year_end',
        }),
      );
      await expect(
        inBook(book, (tx) =>
          setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.rest,
            status: 'closed',
            reasonCode: 'year_end',
          }),
        ),
      ).rejects.toMatchObject({ code: 'finance.earlier_period_open' });
      const history = await inBook(
        book,
        async (tx) =>
          (
            await tx.execute<{ from_status: string | null; to_status: string }>(
              sql`SELECT h.from_status, h.to_status FROM finance.status_history h
                 WHERE h.tenant_id = ${book.tenantId}::uuid AND h.entity_id = ${book.rest}::uuid
                 ORDER BY h.id`,
            )
          ).rows,
      );
      expect(history).toEqual([
        { from_status: null, to_status: 'open' },
        { from_status: 'open', to_status: 'closing' },
      ]);
    });

    it('opens only the next period: never an earlier, overlapping or gapped one (review B1)', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Next'),
      );
      const open = (periodStart: string, periodEnd: string) =>
        inBook(book, (tx) =>
          openAccountingPeriod(tx, { tenantId: book.tenantId, periodStart, periodEnd }),
        );
      for (const [start, end] of [
        ['2025-12-01', '2025-12-31'],
        ['2026-12-15', '2027-01-15'],
        ['2027-02-01', '2027-02-28'],
      ] as const) {
        await expect(open(start, end)).rejects.toMatchObject({ code: 'finance.period_not_next' });
      }
      await expect(open('2027-01-01', '2027-01-31')).resolves.toMatch(/^[0-9a-f-]{36}$/);
    });

    it('refuses an entry dated on or before a closed period end, even in a period slipped in behind it', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Backdate'),
      );
      await inBook(book, async (tx) => {
        for (const status of ['closing', 'closed'] as const) {
          await setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.january,
            status,
            reasonCode: 'month_end',
          });
        }
      });
      // The table wall: an open December 2025 period inserted directly by
      // the ledger owner (the function refuses it), then an entry in it.
      const failure = await asLedgerOwner(book.tenantId, async (client) => {
        const period = await client.query<{ id: string }>(
          `INSERT INTO finance.accounting_periods (tenant_id, period_start, period_end)
           VALUES ($1, '2025-12-01', '2025-12-31') RETURNING id`,
          [book.tenantId],
        );
        await client.query(
          `INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind,
                                               idempotency_key, request_hash, posted_by_type)
           VALUES ($1, $2, '2025-12-15', 'adjustment', $3, decode(repeat('ab', 32), 'hex'),
                   'system')`,
          [book.tenantId, period.rows[0]!.id, key()],
        );
      });
      expect(failure?.message).toContain('finance.date_in_closed_time');
    });

    it('serialises a period open behind a concurrent close of the same book (review B1)', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Race'),
      );
      await inBook(book, (tx) =>
        setAccountingPeriodStatus(tx, {
          tenantId: book.tenantId,
          periodId: book.january,
          status: 'closing',
          reasonCode: 'month_end',
        }),
      );
      const session = async () => {
        const client = await connect('app_api', DB);
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_ids', $1, true)`, [`{${book.tenantId}}`]);
        await client.query(`SELECT set_config('app.person_id', $1, true)`, [personA]);
        return client;
      };
      const closer = await session();
      const opener = await session();
      try {
        await closer.query(
          `SELECT finance.set_accounting_period_status($1, $2, 'closed', 'month_end', NULL)`,
          [book.tenantId, book.january],
        );
        let settled = false;
        const opening = opener
          .query(`SELECT finance.open_accounting_period($1, '2027-01-01', '2027-01-31', NULL)`, [
            book.tenantId,
          ])
          .finally(() => {
            settled = true;
          });
        await new Promise((resolve) => setTimeout(resolve, 300));
        // The open waits for the close's per-book lock (advisory key 16).
        expect(settled).toBe(false);
        await closer.query('COMMIT');
        await opening;
        await opener.query('COMMIT');
      } finally {
        await closer.query('ROLLBACK').catch(() => undefined);
        await opener.query('ROLLBACK').catch(() => undefined);
        await Promise.all([closer.end(), opener.end()]);
      }
      const periods = await inBook(book, async (tx) =>
        (
          await tx.execute<{ status: string }>(
            sql`SELECT p.status FROM finance.accounting_periods p
                 WHERE p.tenant_id = ${book.tenantId}::uuid ORDER BY p.period_start`,
          )
        ).rows.map((row) => row.status),
      );
      expect(periods).toEqual(['closed', 'open', 'open']);
    });

    it('lists account balances from the last close plus later lines, equal to the full sums (review S2)', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Balances'),
      );
      const credit = (amount: bigint, effectiveOn: string) =>
        adjustment(book, 1n, {
          effectiveOn,
          lines: [
            { accountId: book.cash, currency: XTS, amountMinor: amount },
            { accountId: book.credit, currency: XTS, amountMinor: -amount },
          ],
        });
      await inBook(book, async (tx) => {
        await postJournalEntry(tx, adjustment(book, 700n, { effectiveOn: '2026-01-10' }));
        await postJournalEntry(tx, credit(400n, '2026-01-12'));
        await postJournalEntry(tx, adjustment(book, 50n, { effectiveOn: '2026-02-10' }));
      });
      await inBook(book, async (tx) => {
        for (const status of ['closing', 'closed'] as const) {
          await setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.january,
            status,
            reasonCode: 'month_end',
          });
        }
        await postJournalEntry(tx, credit(25n, '2026-03-01'));
      });
      const caller = { personId: personA, tenantIds: [book.tenantId] };
      const listed = await listLedgerAccounts(api.reader, caller, book.tenantId, { limit: 100 });
      for (const account of listed) {
        expect({ id: account.id, balance: account.balance.amountMinor }).toEqual({
          id: account.id,
          balance: (await lineSum(book, account.id)).toString(),
        });
        expect(
          (await readLedgerAccount(api.reader, caller, book.tenantId, account.id)).balance,
        ).toEqual(account.balance);
      }
      expect(listed.find((account) => account.id === book.cash)?.balance.amountMinor).toBe('1175');
      expect(listed.find((account) => account.id === book.credit)?.balance.amountMinor).toBe(
        '-425',
      );
    });

    it('cuts a ledger read off at its statement timeout (review S2)', async () => {
      expect(LEDGER_READ_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
      const failure = await failureOf(
        withTransactionContext(
          api.reader,
          staff(bookA.tenantId),
          (tx) => tx.execute(sql`SELECT pg_sleep(0.2)`),
          {
            statementTimeoutMs: 20,
          },
        ),
      );
      expect(failure.code).toBe('57014');
    });
  });

  describe('append-only history (D8)', () => {
    it('refuses to edit or delete a journal line or entry, for app roles and the table owner', async () => {
      const posted = await inBook(bookA, (tx) => postJournalEntry(tx, adjustment(bookA, 300n)));
      for (const clients of [api, worker]) {
        for (const statement of [
          sql`UPDATE finance.journal_lines SET amount_minor = 1 WHERE entry_id = ${posted.entryId}::uuid`,
          sql`DELETE FROM finance.journal_lines WHERE entry_id = ${posted.entryId}::uuid`,
          sql`UPDATE finance.journal_entries SET kind = 'invoice' WHERE id = ${posted.entryId}::uuid`,
          sql`DELETE FROM finance.journal_entries WHERE id = ${posted.entryId}::uuid`,
        ]) {
          const failure = await failureOf(
            withTransactionContext(clients.writer, staff(bookA.tenantId), (tx) =>
              tx.execute(statement),
            ),
          );
          expect(failure.code).toBe('42501');
        }
      }
      for (const statement of [
        'UPDATE finance.journal_lines SET amount_minor = amount_minor WHERE entry_id = $1',
        'DELETE FROM finance.journal_lines WHERE entry_id = $1',
        "UPDATE finance.journal_entries SET description = 'edited' WHERE id = $1",
      ]) {
        const failure = await failureOf(owner.query(statement, [posted.entryId]));
        expect(failure.message).toContain('is append-only');
      }
      const truncate = await failureOf(owner.query('TRUNCATE finance.journal_lines'));
      expect(truncate.message).toContain('is append-only');
      expect(await lineSum(bookA, bookA.cash)).toBeGreaterThan(0n);
    });
  });

  describe('corrections are reversals', () => {
    it('reverses an entry with negated lines, once, and never a reversal', async () => {
      const book = await openBook(
        await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Reversal'),
      );
      const original = await inBook(book, (tx) => postJournalEntry(tx, adjustment(book, 4200n)));
      const reversal = await inBook(book, (tx) =>
        reverseJournalEntry(tx, {
          tenantId: book.tenantId,
          entryId: original.entryId,
          idempotencyKey: key(),
          effectiveOn: '2026-12-20',
          reasonCode: 'refund_in_provider',
        }),
      );

      const rows = await inBook(
        book,
        async (tx) =>
          (
            await tx.execute<{ kind: string; reverses: string | null; reason_code: string | null }>(
              sql`SELECT e.kind, e.reverses_entry_id::text AS reverses, e.reason_code
                  FROM finance.journal_entries e
                 WHERE e.tenant_id = ${book.tenantId}::uuid AND e.id = ${reversal.entryId}::uuid`,
            )
          ).rows,
      );
      expect(rows).toEqual([
        { kind: 'reversal', reverses: original.entryId, reason_code: 'refund_in_provider' },
      ]);
      const lines = await inBook(
        book,
        async (tx) =>
          (
            await tx.execute<{ entry: string; account_id: string; amount: string }>(
              sql`SELECT l.entry_id::text AS entry, l.account_id::text, l.amount_minor::text AS amount
                  FROM finance.journal_lines l
                 WHERE l.tenant_id = ${book.tenantId}::uuid
                   AND l.entry_id IN (${original.entryId}::uuid, ${reversal.entryId}::uuid)
                 ORDER BY l.entry_id = ${original.entryId}::uuid DESC, l.line_no`,
            )
          ).rows,
      );
      expect(lines.map((line) => [line.account_id, line.amount])).toEqual([
        [book.cash, '4200'],
        [book.revenue, '-4200'],
        [book.cash, '-4200'],
        [book.revenue, '4200'],
      ]);
      expect(await lineSum(book, book.cash)).toBe(0n);

      await expect(
        inBook(book, (tx) =>
          reverseJournalEntry(tx, {
            tenantId: book.tenantId,
            entryId: original.entryId,
            idempotencyKey: key(),
            effectiveOn: '2026-12-20',
            reasonCode: 'again',
          }),
        ),
      ).rejects.toMatchObject({ code: 'finance.entry_already_reversed' });
      await expect(
        inBook(book, (tx) =>
          reverseJournalEntry(tx, {
            tenantId: book.tenantId,
            entryId: reversal.entryId,
            idempotencyKey: key(),
            effectiveOn: '2026-12-20',
            reasonCode: 'undo',
          }),
        ),
      ).rejects.toMatchObject({ code: 'finance.reversal_of_reversal' });
    });
  });

  it('refuses the second of two concurrent reversals of one entry (review N4)', async () => {
    const book = await openBook(
      await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Twin'),
    );
    const original = await inBook(book, (tx) => postJournalEntry(tx, adjustment(book, 900n)));
    const reverse = (clients: DatabaseClients) =>
      withTransactionContext(clients.writer, staff(book.tenantId), (tx) =>
        reverseJournalEntry(tx, {
          tenantId: book.tenantId,
          entryId: original.entryId,
          idempotencyKey: key(),
          effectiveOn: '2026-12-20',
          reasonCode: 'duplicate_charge',
        }),
      );
    const results = await Promise.allSettled([reverse(api), reverse(worker)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((result) => result.status === 'rejected');
    expect((refused as PromiseRejectedResult).reason).toMatchObject({
      code: 'finance.entry_already_reversed',
    });
  });

  describe('retries are safe (FINF-04)', () => {
    it('returns the same entry for the same key and refuses another request with it', async () => {
      const request = adjustment(bookA, 1500n);
      const first = await inBook(bookA, (tx) => postJournalEntry(tx, request));
      const again = await inBook(bookA, (tx) => postJournalEntry(tx, request));
      expect(first.replayed).toBe(false);
      expect(again).toEqual({ entryId: first.entryId, replayed: true });

      const count = await inBook(
        bookA,
        async (tx) =>
          (
            await tx.execute<{ n: number }>(
              sql`SELECT count(*)::int AS n FROM finance.journal_entries e
                 WHERE e.tenant_id = ${bookA.tenantId}::uuid
                   AND e.idempotency_key = ${request.idempotencyKey}`,
            )
          ).rows[0]!.n,
      );
      expect(count).toBe(1);

      const different = { ...adjustment(bookA, 1501n), idempotencyKey: request.idempotencyKey };
      await expect(inBook(bookA, (tx) => postJournalEntry(tx, different))).rejects.toMatchObject({
        code: 'finance.idempotency_mismatch',
      });
    });

    it('answers concurrent retries with one entry', async () => {
      const request = adjustment(bookA, 1700n);
      const results = await Promise.allSettled([
        inBook(bookA, (tx) => postJournalEntry(tx, request)),
        withTransactionContext(worker.writer, staff(bookA.tenantId), (tx) =>
          postJournalEntry(tx, request),
        ),
      ]);
      const posted = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      expect(posted).toHaveLength(2);
      expect(new Set(posted.map((entry) => entry.entryId)).size).toBe(1);
      expect(posted.filter((entry) => entry.replayed)).toHaveLength(1);
    });
  });

  describe('enforced balances (D6)', () => {
    it('refuses a posting that takes a no-negative account below zero and versions each posting', async () => {
      const credit = (amount: bigint) =>
        adjustment(bookB, 1n, {
          lines: [
            { accountId: bookB.cash, currency: XTS, amountMinor: amount },
            { accountId: bookB.credit, currency: XTS, amountMinor: -amount },
          ],
        });
      const first = await inBook(bookB, (tx) => postJournalEntry(tx, credit(1000n)));
      await expect(
        inBook(bookB, (tx) => postJournalEntry(tx, credit(-1001n))),
      ).rejects.toMatchObject({ code: 'finance.balance_insufficient' });
      await inBook(bookB, (tx) => postJournalEntry(tx, credit(-1000n)));

      const state = await inBook(bookB, async (tx) => {
        const balance = await tx.execute<{ posted: string; version: string }>(
          sql`SELECT b.posted_minor::text AS posted, b.version::text AS version
                FROM finance.account_balances b
               WHERE b.tenant_id = ${bookB.tenantId}::uuid AND b.account_id = ${bookB.credit}::uuid`,
        );
        const line = await tx.execute<{ version: string | null }>(
          sql`SELECT l.account_version::text AS version FROM finance.journal_lines l
               WHERE l.tenant_id = ${bookB.tenantId}::uuid AND l.entry_id = ${first.entryId}::uuid
                 AND l.account_id = ${bookB.credit}::uuid`,
        );
        return { ...balance.rows[0]!, lineVersion: line.rows[0]!.version };
      });
      expect(state).toEqual({ posted: '0', version: '2', lineVersion: '1' });
    });
  });

  describe('gap-free numbering (D13)', () => {
    it('hands out 1, 2, 3 with no gap when an issuing transaction rolls back', async () => {
      const series = { tenantId: bookA.tenantId, seriesCode: 'invoice', periodYear: 2026 };
      expect(await inBook(bookA, (tx) => allocateDocumentNumber(tx, series))).toBe(1n);
      await expect(
        inBook(bookA, async (tx) => {
          expect(await allocateDocumentNumber(tx, series)).toBe(2n);
          throw new Error('issue failed after numbering');
        }),
      ).rejects.toThrow('issue failed after numbering');
      expect(await inBook(bookA, (tx) => allocateDocumentNumber(tx, series))).toBe(2n);
      expect(await inBook(bookA, (tx) => allocateDocumentNumber(tx, series))).toBe(3n);

      const skip = await failureOf(
        inBook(bookA, (tx) =>
          tx.execute(
            sql`UPDATE finance.document_series SET next_value = next_value + 5
                 WHERE tenant_id = ${bookA.tenantId}::uuid AND series_code = 'invoice'`,
          ),
        ),
      );
      expect(skip.message).toContain('finance.series_step');
    });
  });

  describe('tenant walls (TEN-01..03)', () => {
    it('refuses a write to a book outside the caller scope', async () => {
      await expect(
        inBook(bookA, (tx) => postJournalEntry(tx, adjustment(bookB, 10n))),
      ).rejects.toMatchObject({ code: 'finance.tenant_out_of_scope' });
      await expect(
        inBook(bookA, (tx) =>
          postJournalEntry(tx, {
            ...adjustment(bookA, 10n),
            lines: [
              { accountId: bookB.cash, currency: XTS, amountMinor: 10n },
              { accountId: bookA.revenue, currency: XTS, amountMinor: -10n },
            ],
          }),
        ),
      ).rejects.toMatchObject({ code: 'finance.account_not_found' });
    });

    it("hides every ledger table's rows of another tenant from every login role", async () => {
      // Rows in both books for every table: entries, lines, snapshots and
      // history come from the setup above and these calls.
      for (const book of [bookA, bookB]) {
        await inBook(book, async (tx) => {
          await postJournalEntry(tx, adjustment(book, 11n, { effectiveOn: '2026-01-05' }));
          await allocateDocumentNumber(tx, {
            tenantId: book.tenantId,
            seriesCode: 'credit_note',
            periodYear: 2026,
          });
          await setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.january,
            status: 'closing',
            reasonCode: 'month_end',
          });
          await setAccountingPeriodStatus(tx, {
            tenantId: book.tenantId,
            periodId: book.january,
            status: 'closed',
            reasonCode: 'month_end',
          });
        });
      }
      const probes: [table: string, updateColumn: string][] = [
        ['finance.ledger_accounts', 'status'],
        ['finance.account_balances', 'version'],
        ['finance.accounting_periods', 'status'],
        ['finance.journal_entries', 'kind'],
        ['finance.journal_lines', 'amount_minor'],
        ['finance.account_balance_snapshots', 'closing_minor'],
        ['finance.status_history', 'to_status'],
      ];
      const violations: string[] = [];
      for (const [table, updateColumn] of probes) {
        violations.push(
          ...(await checkCrossTenantIsolation({
            database: DB,
            table,
            tenantColumn: 'tenant_id',
            own: bookA.tenantId,
            other: bookB.tenantId,
            readers: ['app_api', 'app_worker'],
            updateColumn,
          })),
        );
      }
      violations.push(
        ...(await checkCrossTenantIsolation({
          database: DB,
          table: 'finance.document_series',
          tenantColumn: 'tenant_id',
          own: bookA.tenantId,
          other: bookB.tenantId,
          readers: ['app_api', 'app_worker'],
          updateColumn: 'updated_at',
          insertProbe: (tenantId) =>
            sql`INSERT INTO finance.document_series (tenant_id, series_code, period_year, next_value)
                VALUES (${tenantId}::uuid, 'probe', 2026, 2)`,
        })),
      );
      expect(violations).toEqual([]);
    });
  });

  it('writes one audit event per ledger write, on the book stream, with codes only', async () => {
    const book = await openBook(
      await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise Audit'),
    );
    const request = adjustment(book, 250n);
    const posted = await inBook(book, (tx) => postJournalEntry(tx, request));
    await inBook(book, (tx) => postJournalEntry(tx, request));

    const reader = createTestClients('app_audit_reader', DB);
    try {
      const events = await withTransactionContext(
        reader.writer,
        { tenantIds: [book.tenantId], personId: null, scopeAll: false },
        async (tx) =>
          (
            await tx.execute<{
              action: string;
              category: string;
              actor_type: string;
              actor_id: string | null;
              target_id: string | null;
              reason_code: string | null;
            }>(
              sql`SELECT e.action, e.category, e.actor_type, e.actor_id::text, e.target_id::text,
                         e.reason_code
                    FROM audit.events e
                   WHERE e.tenant_id = ${book.tenantId}::uuid AND e.category = 'finance'
                   ORDER BY e.id`,
            )
          ).rows,
      );
      expect(events.map((event) => event.action)).toEqual([
        'finance.ledger_account.opened',
        'finance.ledger_account.opened',
        'finance.ledger_account.opened',
        'finance.ledger_account.opened',
        'finance.ledger_account.opened',
        'finance.accounting_period.opened',
        'finance.accounting_period.opened',
        // One for the posting; the replay wrote nothing.
        'finance.journal_entry.posted',
      ]);
      expect(events.at(-1)).toEqual({
        action: 'finance.journal_entry.posted',
        category: 'finance',
        actor_type: 'person',
        actor_id: personA,
        target_id: posted.entryId,
        // A posting has no reason; its kind is on the entry (review nit).
        reason_code: null,
      });
    } finally {
      await reader.close();
    }
  });

  it('refuses a ledger write in a session with no actor (API without a person or service)', async () => {
    await expect(
      withTransactionContext(
        api.writer,
        { tenantIds: [bookA.tenantId], personId: null, scopeAll: false },
        (tx) => postJournalEntry(tx, adjustment(bookA, 5n)),
      ),
    ).rejects.toMatchObject({ code: 'finance.actor_required' });
  });
});
