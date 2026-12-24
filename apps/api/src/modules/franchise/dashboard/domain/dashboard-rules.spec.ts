import {
  addDays,
  civilDateIn,
  dashboardWindow,
  orderAttention,
  weekEvents,
} from './dashboard-rules.js';

// The franchise dashboard's date and ordering rules (Milestone 1 task 34;
// SRS OPS-01; database design D7: civil dates in the franchise's zone).

describe('franchise dashboard rules (M1-34, OPS-01)', () => {
  it('counts the month in the franchise zone, not in UTC (D7)', () => {
    // 21:30 UTC on 30 November is already 1 December in Dubai (UTC+4).
    const now = new Date('2026-11-30T21:30:00Z');
    expect(civilDateIn(now, 'UTC')).toBe('2026-11-30');
    const dubai = dashboardWindow(now, 'Asia/Dubai');
    expect(dubai).toMatchObject({
      today: '2026-12-01',
      month: '2026-12',
      monthStart: '2026-12-01',
      monthEnd: '2027-01-01',
      previousMonth: '2026-11',
      previousMonthStart: '2026-11-01',
      weekEnd: '2026-12-08',
      // Expiring within 30 days: up to and including 31 December.
      soonEnd: '2027-01-01',
    });
    expect(dashboardWindow(now, 'UTC').month).toBe('2026-11');
  });

  it('rolls over the year for January and keeps month ends exact', () => {
    const window = dashboardWindow(new Date('2027-01-15T12:00:00Z'), 'Asia/Karachi');
    expect(window).toMatchObject({
      month: '2027-01',
      monthEnd: '2027-02-01',
      previousMonth: '2026-12',
      previousMonthStart: '2026-12-01',
    });
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  it('refuses a time zone the runtime does not know', () => {
    expect(() => dashboardWindow(new Date(), 'Example/Nowhere')).toThrow(RangeError);
  });

  it('shows only items with a count, the blocking ones first', () => {
    expect(
      orderAttention([
        { code: 'staff_checks_expiring', count: 2, dueOn: '2026-12-20' },
        { code: 'tickets_past_time_limit', count: 0, dueOn: null },
        { code: 'contract_renewal_due', count: 1, dueOn: '2027-06-30' },
        { code: 'staff_checks_expired', count: 1, dueOn: '2026-12-01' },
      ]).map((item) => item.code),
    ).toEqual(['staff_checks_expired', 'contract_renewal_due', 'staff_checks_expiring']);
  });

  it('keeps the week to the seven days from today, by day and then by kind', () => {
    const window = dashboardWindow(new Date('2026-12-15T08:00:00Z'), 'UTC');
    expect(
      weekEvents(window, {
        students_start: [
          { date: '2026-12-17', count: 46 },
          { date: '2026-12-22', count: 3 },
        ],
        offer_replies_due: [{ date: '2026-12-15', count: 2 }],
        staff_checks_expire: [
          { date: '2026-12-17', count: 1 },
          { date: '2026-12-14', count: 1 },
          { date: '2026-12-16', count: 0 },
        ],
      }),
    ).toEqual([
      { date: '2026-12-15', code: 'offer_replies_due', count: 2 },
      { date: '2026-12-17', code: 'students_start', count: 46 },
      { date: '2026-12-17', code: 'staff_checks_expire', count: 1 },
    ]);
  });
});
