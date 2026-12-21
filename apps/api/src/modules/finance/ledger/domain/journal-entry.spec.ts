import { checkPosting, checkReversal, type PostJournalEntryInput } from './journal-entry.js';
import { LedgerError, ledgerErrorOf } from './ledger-error.js';
import { formatMinorUnits, parseMinorUnits, requireMinorUnits } from './money.js';

// The money rules checked before the database (database design D5, D6;
// Milestone 1 task 17). The database holds each of them again; its own
// tests are in ledger.int.spec.ts.

const TENANT = '019b2a00-0000-7000-8000-00000000f001';
const CASH = '019b2a00-0000-7000-8000-00000000f002';
const REVENUE = '019b2a00-0000-7000-8000-00000000f003';
const USD_CASH = '019b2a00-0000-7000-8000-00000000f004';

function posting(overrides: Partial<PostJournalEntryInput> = {}): PostJournalEntryInput {
  return {
    tenantId: TENANT,
    idempotencyKey: 'posting-key-0001',
    effectiveOn: '2026-12-21',
    kind: 'adjustment',
    lines: [
      { accountId: CASH, currency: 'PKR', amountMinor: 1250n },
      { accountId: REVENUE, currency: 'PKR', amountMinor: -1250n },
    ],
    ...overrides,
  };
}

function refusal(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof LedgerError ? error.code : 'unexpected';
  }
}

describe('money (D5)', () => {
  it('never accepts a floating-point or any other JavaScript number', () => {
    for (const value of [12.5, 1250, 0.1 + 0.2, Number.NaN, '1250']) {
      expect(refusal(() => requireMinorUnits(value))).toBe('finance.amount_not_integer');
    }
    expect(requireMinorUnits(1250n)).toBe(1250n);
  });

  it('parses minor units only from a string of digits', () => {
    expect(parseMinorUnits('-1250')).toBe(-1250n);
    expect(parseMinorUnits('999999999999999999')).toBe(999_999_999_999_999_999n);
    for (const value of ['12.50', '1e3', '0125', '-0', ' 1', 1250, '1000000000000000000']) {
      expect(refusal(() => parseMinorUnits(value))).toBe('finance.amount_invalid');
    }
    expect(formatMinorUnits(-1250n)).toBe('-1250');
  });
});

describe('posting checks (D6)', () => {
  it('accepts a balanced entry', () => {
    expect(refusal(() => checkPosting(posting()))).toBeUndefined();
  });

  it('refuses an unbalanced entry', () => {
    const lines = [
      { accountId: CASH, currency: 'PKR', amountMinor: 1250n },
      { accountId: REVENUE, currency: 'PKR', amountMinor: -1249n },
    ];
    expect(refusal(() => checkPosting(posting({ lines })))).toBe('finance.entry_unbalanced');
  });

  it('refuses an entry that balances in total but not per currency', () => {
    const lines = [
      { accountId: CASH, currency: 'PKR', amountMinor: 100n },
      { accountId: USD_CASH, currency: 'USD', amountMinor: -100n },
    ];
    expect(refusal(() => checkPosting(posting({ lines })))).toBe('finance.entry_unbalanced');
  });

  it('refuses a float amount even when the entry would balance', () => {
    const lines = [
      { accountId: CASH, currency: 'PKR', amountMinor: 12.5 as unknown as bigint },
      { accountId: REVENUE, currency: 'PKR', amountMinor: -12.5 as unknown as bigint },
    ];
    expect(refusal(() => checkPosting(posting({ lines })))).toBe('finance.amount_not_integer');
  });

  it('refuses zero amounts, single lines, bad currencies and a reversal kind', () => {
    expect(
      refusal(() =>
        checkPosting(
          posting({
            lines: [
              { accountId: CASH, currency: 'PKR', amountMinor: 0n },
              { accountId: REVENUE, currency: 'PKR', amountMinor: 0n },
            ],
          }),
        ),
      ),
    ).toBe('finance.amount_invalid');
    expect(refusal(() => checkPosting(posting({ lines: posting().lines.slice(0, 1) })))).toBe(
      'finance.entry_too_short',
    );
    expect(
      refusal(() =>
        checkPosting(
          posting({
            lines: [
              { accountId: CASH, currency: 'pkr', amountMinor: 1n },
              { accountId: REVENUE, currency: 'pkr', amountMinor: -1n },
            ],
          }),
        ),
      ),
    ).toBe('finance.currency_invalid');
    expect(
      refusal(() => checkPosting(posting({ kind: 'reversal' as unknown as 'adjustment' }))),
    ).toBe('finance.kind_invalid');
    expect(refusal(() => checkPosting(posting({ effectiveOn: '2026-02-30' })))).toBe(
      'finance.date_invalid',
    );
    expect(refusal(() => checkPosting(posting({ idempotencyKey: 'short' })))).toBe(
      'finance.key_invalid',
    );
  });

  it('needs a reason code for a reversal', () => {
    const reversal = {
      tenantId: TENANT,
      entryId: CASH,
      idempotencyKey: 'reversal-key-0001',
      effectiveOn: '2026-12-21',
      reasonCode: 'refund_in_provider',
    };
    expect(refusal(() => checkReversal(reversal))).toBeUndefined();
    expect(refusal(() => checkReversal({ ...reversal, reasonCode: 'Free text reason' }))).toBe(
      'finance.reason_invalid',
    );
  });
});

describe('database refusals (PG-8)', () => {
  it('maps a ledger function message to its fixed code and nothing else', () => {
    const wrapped = new Error('query failed', {
      cause: new Error('finance.period_not_open: no open period holds this date'),
    });
    expect(ledgerErrorOf(wrapped)?.code).toBe('finance.period_not_open');
    expect(ledgerErrorOf(new Error('finance.not_a_code: x'))).toBeUndefined();
    expect(
      ledgerErrorOf(new Error('relation finance.journal_lines does not exist')),
    ).toBeUndefined();
  });
});
