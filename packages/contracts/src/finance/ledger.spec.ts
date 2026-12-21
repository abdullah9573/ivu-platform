import {
  JournalEntrySchema,
  ListLedgerAccountsQuerySchema,
  MinorUnitsSchema,
  MoneySchema,
} from '../index.js';

// Money in contracts (database design D5; Milestone 1 rule "Money"; task
// 17): integer minor units as a string of digits plus an ISO 4217 code,
// never a floating-point number.

const ID = '019b2a00-0000-7000-8000-000000000201';
const ACCOUNT = '019b2a00-0000-7000-8000-000000000202';

describe('money contracts (D5)', () => {
  it.each(['0', '1250', '-1250', '999999999999999999', '-999999999999999999'])(
    'accepts the integer minor units %s',
    (value) => {
      expect(MinorUnitsSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each([
    ['a fraction', '12.50'],
    ['an exponent', '1e3'],
    ['a leading zero', '0125'],
    ['a plus sign', '+12'],
    ['spaces', ' 12'],
    ['a thousands separator', '1,250'],
    ['too many digits', '1000000000000000000'],
    ['a bare minus', '-'],
    ['minus zero', '-0'],
  ])('refuses %s', (_label, value) => {
    expect(MinorUnitsSchema.safeParse(value).success).toBe(false);
  });

  it('refuses a JSON number, whole or not: amounts travel as strings', () => {
    for (const amountMinor of [1250, 12.5, Number.MAX_SAFE_INTEGER]) {
      expect(MoneySchema.safeParse({ amountMinor, currency: 'PKR' }).success).toBe(false);
    }
    expect(MoneySchema.safeParse({ amountMinor: '1250', currency: 'PKR' }).success).toBe(true);
  });

  it('needs an ISO 4217 code and nothing else', () => {
    for (const currency of ['pkr', 'PK', 'PKRS', 'Rs']) {
      expect(MoneySchema.safeParse({ amountMinor: '1', currency }).success).toBe(false);
    }
    expect(MoneySchema.safeParse({ amountMinor: '1', currency: 'PKR', fx: '1.0' }).success).toBe(
      false,
    );
  });
});

describe('ledger read contracts (task 17)', () => {
  it('describes an entry with at least two lines in minor units', () => {
    const entry = {
      id: ID,
      periodId: ID,
      effectiveOn: '2026-12-21',
      recordedAt: '2026-12-21T10:00:00.000Z',
      kind: 'adjustment',
      description: null,
      reasonCode: null,
      source: null,
      reversesEntryId: null,
      postedByType: 'person',
      lines: [
        {
          lineNo: 1,
          accountId: ACCOUNT,
          amount: { amountMinor: '500', currency: 'PKR' },
          memoCode: null,
        },
        {
          lineNo: 2,
          accountId: ACCOUNT,
          amount: { amountMinor: '-500', currency: 'PKR' },
          memoCode: null,
        },
      ],
    };
    expect(JournalEntrySchema.safeParse(entry).success).toBe(true);
    expect(JournalEntrySchema.safeParse({ ...entry, lines: entry.lines.slice(0, 1) }).success).toBe(
      false,
    );
    expect(
      JournalEntrySchema.safeParse({
        ...entry,
        lines: entry.lines.map((line) => ({ ...line, amount: { ...line.amount, amountMinor: 5 } })),
      }).success,
    ).toBe(false);
  });

  it('refuses an unknown filter such as a tenant id in the query (API-1)', () => {
    expect(ListLedgerAccountsQuerySchema.safeParse({ currency: 'PKR' }).success).toBe(true);
    expect(ListLedgerAccountsQuerySchema.safeParse({ tenantId: ID }).success).toBe(false);
  });
});
