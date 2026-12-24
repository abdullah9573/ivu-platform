import {
  addDays,
  remediationOverdue,
  renewalMilestoneDue,
  renewalTermProblem,
} from './renewal-rules.js';

// The renewal rules (Milestone 1 task 50, FMS-10): which reminder is due,
// when an item is overdue and which renewal terms continue a version.

describe('renewal reminder milestones (FMS-10)', () => {
  // A version expiring 2027-12-31 with 180 days' notice: notice on 2027-07-04.
  const EXPIRES = '2027-12-31';
  const NOTICE = addDays(EXPIRES, -180);

  it.each([
    ['2027-07-03', null],
    [NOTICE, { milestone: 'notice', dueOn: NOTICE }],
    ['2027-09-01', { milestone: 'notice', dueOn: NOTICE }],
    ['2027-10-02', { milestone: 'days_90', dueOn: '2027-10-02' }],
    ['2027-12-01', { milestone: 'days_30', dueOn: '2027-12-01' }],
    ['2027-12-24', { milestone: 'days_7', dueOn: '2027-12-24' }],
    [EXPIRES, { milestone: 'days_7', dueOn: '2027-12-24' }],
    ['2028-01-01', { milestone: 'lapsed', dueOn: '2028-01-01' }],
    ['2028-06-30', { milestone: 'lapsed', dueOn: '2028-01-01' }],
  ])('on %s the latest due milestone is %j', (today, expected) => {
    expect(renewalMilestoneDue(EXPIRES, NOTICE, today)).toEqual(expected);
  });

  it('skips the fixed reminders that fall on or before a short notice date', () => {
    // 30 days' notice: only the notice date and the 7-day reminder follow.
    const notice = addDays(EXPIRES, -30);
    expect(renewalMilestoneDue(EXPIRES, notice, addDays(EXPIRES, -40))).toBeNull();
    expect(renewalMilestoneDue(EXPIRES, notice, notice)).toEqual({
      milestone: 'notice',
      dueOn: notice,
    });
    expect(renewalMilestoneDue(EXPIRES, notice, addDays(EXPIRES, -7))).toEqual({
      milestone: 'days_7',
      dueOn: addDays(EXPIRES, -7),
    });
  });
});

describe('overdue remediation', () => {
  it('is overdue the day after its due date until it is closed', () => {
    expect(remediationOverdue('2027-05-01', 'open', '2027-05-01')).toBe(false);
    expect(remediationOverdue('2027-05-01', 'open', '2027-05-02')).toBe(true);
    expect(remediationOverdue('2027-05-01', 'evidence_submitted', '2027-05-02')).toBe(true);
    expect(remediationOverdue('2027-05-01', 'closed', '2027-06-01')).toBe(false);
  });
});

describe('renewal terms', () => {
  const current = { effectiveFrom: '2025-01-01', expiresOn: '2027-12-31' };

  it('accepts a term that starts the day after expiry, or earlier, and ends later', () => {
    const term = { effectiveFrom: '2028-01-01', expiresOn: '2030-12-31', renewalNoticeDays: 180 };
    expect(renewalTermProblem(current, term)).toBeNull();
    expect(renewalTermProblem(current, { ...term, effectiveFrom: '2027-06-01' })).toBeNull();
  });

  it.each([
    ['a gap in cover', { effectiveFrom: '2028-01-02', expiresOn: '2030-12-31' }],
    ['no extension', { effectiveFrom: '2028-01-01', expiresOn: '2027-12-31' }],
    ['a start before the current one', { effectiveFrom: '2024-12-31', expiresOn: '2030-12-31' }],
    ['a notice before the start', { effectiveFrom: '2028-01-01', expiresOn: '2028-03-01' }],
    ['an invalid date', { effectiveFrom: 'not-a-date', expiresOn: '2030-12-31' }],
  ])('refuses %s', (_label, dates) => {
    expect(renewalTermProblem(current, { ...dates, renewalNoticeDays: 180 })).toBe(
      'franchise.renewal_version_invalid',
    );
  });
});
