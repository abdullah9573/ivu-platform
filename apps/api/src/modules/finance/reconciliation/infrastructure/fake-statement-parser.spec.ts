import { ReconciliationError } from '../domain/reconciliation-error.js';
import { MAX_STATEMENT_LINES } from '../domain/statement-parser.js';
import { createStatementParser } from './statement-parser-factory.js';
import {
  FAKE_STATEMENT_FORMAT,
  FakeStatementParser,
  fakeStatementFile,
} from './fake-statement-parser.js';

// The fake provider's statement format (Milestone 1 task 32 "Done when": an
// import above the row cap is refused; a cell that starts with `=`, `+`,
// `-` or `@` is refused; FINF-05). Fake data only.

const parser = new FakeStatementParser({ nodeEnv: 'test' });
const text = (value: string) => new TextEncoder().encode(value);

const HEAD = [
  FAKE_STATEMENT_FORMAT,
  'statement_ref,account_ref,currency,period_start,period_end',
  'stmt_example_1,acct_example,XTS,2027-01-01,2027-01-31',
  'line_no,kind,provider_ref,amount_minor,booked_on',
];

function file(...lines: string[]): Uint8Array {
  return text([...HEAD, ...lines].join('\n'));
}

function refusal(bytes: Uint8Array): string | undefined {
  try {
    parser.parse(bytes);
    return undefined;
  } catch (error) {
    return error instanceof ReconciliationError ? error.code : 'other';
  }
}

describe('fake statement parser (M1-32, FINF-05)', () => {
  it('reads the header and every line with exact minor units', () => {
    const parsed = parser.parse(
      fakeStatementFile({
        statementRef: 'stmt_example_1',
        accountRef: 'acct_example',
        currency: 'XTS',
        periodStart: '2027-01-01',
        periodEnd: '2027-01-31',
        lines: [
          {
            kind: 'charge',
            providerRef: 'fake_pi_1',
            amountMinor: '999999999999999',
            bookedOn: '2027-01-10',
          },
          { kind: 'fee', providerRef: 'fake_fee_1', amountMinor: '29', bookedOn: '2027-01-10' },
          { kind: 'payout', providerRef: 'fake_po_1', amountMinor: '100', bookedOn: '2027-01-31' },
        ],
      }),
    );
    expect(parsed).toMatchObject({
      format: FAKE_STATEMENT_FORMAT,
      statementRef: 'stmt_example_1',
      accountRef: 'acct_example',
      currency: 'XTS',
      periodStart: '2027-01-01',
      periodEnd: '2027-01-31',
    });
    expect(parsed.lines).toEqual([
      {
        lineNo: 1,
        kind: 'charge',
        providerRef: 'fake_pi_1',
        amountMinor: 999_999_999_999_999n,
        bookedOn: '2027-01-10',
      },
      {
        lineNo: 2,
        kind: 'fee',
        providerRef: 'fake_fee_1',
        amountMinor: 29n,
        bookedOn: '2027-01-10',
      },
      {
        lineNo: 3,
        kind: 'payout',
        providerRef: 'fake_po_1',
        amountMinor: 100n,
        bookedOn: '2027-01-31',
      },
    ]);
  });

  it('accepts a statement with no lines', () => {
    expect(parser.parse(file()).lines).toEqual([]);
  });

  it.each(['=', '+', '-', '@'])(
    'refuses a cell that starts with %s (formula injection)',
    (start) => {
      expect(refusal(file(`1,charge,${start}cmd,100,2027-01-10`))).toBe(
        'finance.statement_formula_cell',
      );
      expect(refusal(file(`1,charge,fake_pi_1,${start}100,2027-01-10`))).toBe(
        'finance.statement_formula_cell',
      );
    },
  );

  it('refuses a formula cell in the statement header too', () => {
    const bytes = text(
      [
        FAKE_STATEMENT_FORMAT,
        HEAD[1],
        '=HYPERLINK("x"),acct_example,XTS,2027-01-01,2027-01-31',
        HEAD[3],
      ].join('\n'),
    );
    expect(refusal(bytes)).toBe('finance.statement_formula_cell');
  });

  it('refuses a file above the row cap before parsing any line', () => {
    const lines = Array.from(
      { length: MAX_STATEMENT_LINES + 1 },
      // Not even valid lines: the cap is checked first.
      () => 'x',
    );
    expect(refusal(file(...lines))).toBe('finance.statement_too_many_rows');
  });

  it('accepts exactly the row cap', () => {
    const lines = Array.from(
      { length: MAX_STATEMENT_LINES },
      (_, index) => `${index + 1},charge,fake_pi_${index + 1},100,2027-01-10`,
    );
    expect(parser.parse(file(...lines)).lines).toHaveLength(MAX_STATEMENT_LINES);
  });

  it('refuses a file above the byte cap', () => {
    expect(refusal(new Uint8Array(1024 * 1024 + 1).fill(0x61))).toBe('finance.statement_too_large');
  });

  it.each([
    ['a non-ASCII byte', Uint8Array.of(...text(HEAD.join('\n')), 0x0a, 0xc3, 0xa9)],
    ['a byte order mark', Uint8Array.of(0xef, 0xbb, 0xbf, ...file())],
    ['a NUL byte', Uint8Array.of(...file(), 0x00)],
    ['a quoted cell', file('1,charge,"fake_pi_1",100,2027-01-10')],
    ['a decimal amount', file('1,charge,fake_pi_1,1.50,2027-01-10')],
    ['a zero amount', file('1,charge,fake_pi_1,0,2027-01-10')],
    ['an unknown kind', file('1,transfer,fake_pi_1,100,2027-01-10')],
    ['a line outside the period', file('1,charge,fake_pi_1,100,2027-02-01')],
    ['an impossible date', file('1,charge,fake_pi_1,100,2027-02-30')],
    ['lines out of order', file('2,charge,fake_pi_1,100,2027-01-10')],
    ['an extra cell', file('1,charge,fake_pi_1,100,2027-01-10,x')],
    ['an empty line', file('1,charge,fake_pi_1,100,2027-01-10', '', '')],
    ['another format', text(['other-format', ...HEAD.slice(1)].join('\n'))],
  ])('refuses %s as malformed', (_name, bytes) => {
    expect(refusal(bytes)).toBe('finance.statement_malformed');
  });

  it('refuses the same kind and reference twice', () => {
    expect(
      refusal(file('1,charge,fake_pi_1,100,2027-01-10', '2,charge,fake_pi_1,100,2027-01-11')),
    ).toBe('finance.statement_duplicate_line');
  });

  it('never echoes a cell in its refusal', () => {
    try {
      parser.parse(file('1,charge,secret_value_example,1.5,2027-01-10'));
    } catch (error) {
      expect((error as Error).message).not.toContain('secret_value_example');
    }
  });

  it('refuses to be built outside development and test (fakes never reach production)', () => {
    expect(() => new FakeStatementParser({ nodeEnv: 'production' })).toThrow(ReconciliationError);
    expect(() =>
      createStatementParser({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'fake' }),
    ).toThrow(ReconciliationError);
    expect(
      createStatementParser({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'none' }),
    ).toBeUndefined();
    expect(createStatementParser({ NODE_ENV: 'test', PAYMENT_PROVIDER: 'fake' })?.provider).toBe(
      'fake',
    );
  });
});
