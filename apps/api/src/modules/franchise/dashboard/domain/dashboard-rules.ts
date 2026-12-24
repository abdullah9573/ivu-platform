import type {
  DashboardAttention,
  DashboardAttentionCode,
  DashboardWeekEvent,
  DashboardWeekEventCode,
} from '@ivu/contracts';

// The franchise dashboard's rules that need no database (Milestone 1 task
// 34; SRS OPS-01; database design D7): the month and week as civil dates in
// the franchise's own time zone, the order of "Up next" and the days of
// "At the centre this week".

/** The civil dates the dashboard counts, all in the franchise's zone. */
export interface DashboardWindow {
  readonly timezone: string;
  /**
   * The instant the dashboard is read at (ISO 8601): every "now" in the
   * reads, so one request never mixes two clocks.
   */
  readonly asOf: string;
  /** Today. */
  readonly today: string;
  /** This month, `YYYY-MM`. */
  readonly month: string;
  /** First day of this month. */
  readonly monthStart: string;
  /** First day of the next month (exclusive end). */
  readonly monthEnd: string;
  /** Last month, `YYYY-MM`: the statement's month. */
  readonly previousMonth: string;
  /** First day of last month. */
  readonly previousMonthStart: string;
  /** The day after the seven days that start today (exclusive end). */
  readonly weekEnd: string;
  /** Today plus 30 days: a staff check expiring before then is due soon (OPS-05). */
  readonly soonEnd: string;
}

/** Days ahead within which an expiring staff check is shown in "Up next". */
export const STAFF_CHECK_NOTICE_DAYS = 30;
/** Days in "At the centre this week", today included. */
export const WEEK_DAYS = 7;

function civil(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day)).toISOString().slice(0, 10);
}

/** Adds whole days to a civil date `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return civil(year, month - 1, day + days);
}

/**
 * Today's civil date in `timezone` at `now`. Throws a RangeError for a zone
 * the runtime does not know (the tenant's zone is checked when the tenant is
 * created, task 19).
 */
export function civilDateIn(now: Date, timezone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** The dashboard's month, statement month, week and notice window at `now` in `timezone`. */
export function dashboardWindow(now: Date, timezone: string): DashboardWindow {
  const today = civilDateIn(now, timezone);
  const [year, month] = today.split('-').map(Number) as [number, number, number];
  const monthStart = civil(year, month - 1, 1);
  const previousMonthStart = civil(year, month - 2, 1);
  return {
    timezone,
    asOf: now.toISOString(),
    today,
    month: monthStart.slice(0, 7),
    monthStart,
    monthEnd: civil(year, month, 1),
    previousMonth: previousMonthStart.slice(0, 7),
    previousMonthStart,
    weekEnd: addDays(today, WEEK_DAYS),
    soonEnd: addDays(today, STAFF_CHECK_NOTICE_DAYS + 1),
  };
}

/**
 * The order of "Up next": what blocks the franchise or its students first
 * (staff without current training or with an expired check may not work,
 * OPS-05; a lapsing agreement stops recruitment, FMS-06), then the
 * checklist, the service timers (OPS-09) and checks that expire soon.
 */
export const ATTENTION_ORDER: readonly DashboardAttentionCode[] = [
  'staff_checks_expired',
  'staff_training_missing',
  'contract_renewal_due',
  'onboarding_tasks_reopened',
  'tickets_past_time_limit',
  'staff_checks_expiring',
];

/** The "Up next" list: only items with a count, in `ATTENTION_ORDER`. */
export function orderAttention(items: readonly DashboardAttention[]): DashboardAttention[] {
  return items
    .filter((item) => item.count > 0)
    .sort((a, b) => ATTENTION_ORDER.indexOf(a.code) - ATTENTION_ORDER.indexOf(b.code));
}

/** One module's per-day counts for the week. */
export interface DayCount {
  readonly date: string;
  readonly count: number;
}

const WEEK_ORDER: readonly DashboardWeekEventCode[] = [
  'students_start',
  'offer_replies_due',
  'staff_checks_expire',
];

/**
 * "At the centre this week": each code's days with a count, inside the
 * week, ordered by day and then by code.
 */
export function weekEvents(
  window: DashboardWindow,
  days: Readonly<Record<DashboardWeekEventCode, readonly DayCount[]>>,
): DashboardWeekEvent[] {
  const events: DashboardWeekEvent[] = [];
  for (const code of WEEK_ORDER) {
    for (const day of days[code]) {
      if (day.count > 0 && day.date >= window.today && day.date < window.weekEnd) {
        events.push({ date: day.date, code, count: day.count });
      }
    }
  }
  return events.sort(
    (a, b) =>
      a.date.localeCompare(b.date) || WEEK_ORDER.indexOf(a.code) - WEEK_ORDER.indexOf(b.code),
  );
}
