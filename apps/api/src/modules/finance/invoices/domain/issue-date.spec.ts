import { BillingError } from '../../billing/domain/billing-error.js';
import { requireIssueDate } from './issue-date.js';

// The document date rule (Milestone 1 task 18; database design D7): within
// one day of the server's UTC date, with an injected clock.

function refusal(issuedOn: string, now: Date): string | undefined {
  try {
    requireIssueDate(issuedOn, now);
    return undefined;
  } catch (error) {
    return error instanceof BillingError ? error.code : 'unexpected';
  }
}

describe('document dates (D7)', () => {
  const clock = new Date('2027-01-10T20:30:00Z');

  it('takes the UTC date and one day either side (every time zone)', () => {
    expect(refusal('2027-01-10', clock)).toBeUndefined();
    expect(refusal('2027-01-11', clock)).toBeUndefined();
    expect(refusal('2027-01-09', clock)).toBeUndefined();
  });

  it('refuses a backdated or future-dated document', () => {
    expect(refusal('2027-01-08', clock)).toBe('finance.issue_date_out_of_range');
    expect(refusal('2027-01-12', clock)).toBe('finance.issue_date_out_of_range');
  });

  it('refuses a date that does not exist', () => {
    expect(refusal('2027-02-30', clock)).toBe('finance.date_invalid');
    expect(refusal('10/01/2027', clock)).toBe('finance.date_invalid');
  });
});
