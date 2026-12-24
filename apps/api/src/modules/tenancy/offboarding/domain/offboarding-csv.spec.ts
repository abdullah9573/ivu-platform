import { describe, expect, it } from 'vitest';
import { offboardingCsv, offboardingCsvCell } from './offboarding-csv.js';

describe('offboarding export CSV (task 52, OWASP CSV injection)', () => {
  it('quotes every cell, doubles quotes and defuses a formula start', () => {
    expect(offboardingCsvCell('plain')).toBe('"plain"');
    expect(offboardingCsvCell('a"b')).toBe('"a""b"');
    for (const start of ['=', '+', '-', '@', '\t', '\r']) {
      expect(offboardingCsvCell(`${start}SUM(A1)`)).toBe(`"'${start}SUM(A1)"`);
    }
  });

  it('writes the header and one CRLF line per record, empty cells for missing values', () => {
    const csv = offboardingCsv([
      {
        recordType: 'lead',
        recordId: '00000000-0000-7000-8000-000000000001',
        status: 'new',
        code: 'spring_fair_2027',
        date: '2027-01-02',
        endDate: null,
        count: 1,
      },
      {
        recordType: 'invoice',
        recordId: null,
        status: 'issued',
        code: null,
        date: null,
        endDate: null,
        count: 3,
      },
    ]);
    expect(csv).toBe(
      '"record_type","record_id","status","code","date","end_date","count"\r\n' +
        '"lead","00000000-0000-7000-8000-000000000001","new","spring_fair_2027","2027-01-02","","1"\r\n' +
        '"invoice","","issued","","","","3"\r\n',
    );
  });
});
