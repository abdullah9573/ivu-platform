import { csvCell, periodDays, toCsv } from './report-csv.js';

// Formula-safe CSV of the pilot reports (Milestone 1 task 66 "Done when": a
// cell starting with `=`, `+`, `-` or `@` cannot run as a formula). Fake
// values only.

describe('report CSV (M1-66, CMS-FIN-06)', () => {
  it('defuses every cell that would start a formula', () => {
    for (const value of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx']) {
      expect(csvCell(value)).toBe(`"'${value}"`);
    }
  });

  it('quotes every cell and doubles inner quotes, leaving plain values as they are', () => {
    expect(csvCell('trial_balance')).toBe('"trial_balance"');
    expect(csvCell('100000')).toBe('"100000"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a,b')).toBe('"a,b"');
  });

  it('writes a header and rows with CRLF line ends', () => {
    expect(toCsv(['a', 'b'], [['1', '=2']])).toBe('"a","b"\r\n"1","\'=2"\r\n');
  });

  it('counts both days of a period', () => {
    expect(periodDays('2027-01-01', '2027-01-01')).toBe(1);
    expect(periodDays('2027-01-01', '2027-12-31')).toBe(365);
    expect(periodDays('2028-01-01', '2028-12-31')).toBe(366);
  });
});
