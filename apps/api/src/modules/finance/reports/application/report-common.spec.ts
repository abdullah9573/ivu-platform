import { HttpException } from '@nestjs/common';
import { MAX_REPORT_ROWS } from '../domain/report-csv.js';
import { capReport } from './report-common.js';

// The 10,000-row cap of the pilot reports (Milestone 1 task 66; Milestone 2
// task 8 data test; CMS-FIN-06): every report query reads one row more than
// the cap, and a result above it is refused with a fixed code.

const rows = (count: number) => Array.from({ length: count }, (_, index) => [String(index)]);

describe('capReport (M2-8, CMS-FIN-06)', () => {
  it('passes a report of exactly 10,000 rows', () => {
    const report = { columns: ['n'], rows: rows(MAX_REPORT_ROWS), subjectCount: 0 };
    expect(capReport(report).rows).toHaveLength(10_000);
  });

  it('refuses a report of 10,001 rows with finance.report_too_large', () => {
    const report = { columns: ['n'], rows: rows(MAX_REPORT_ROWS + 1), subjectCount: 0 };
    try {
      capReport(report);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(422);
      expect((error as HttpException).getResponse()).toEqual({ code: 'finance.report_too_large' });
    }
  });
});
