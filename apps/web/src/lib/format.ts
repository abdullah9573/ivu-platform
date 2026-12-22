/** The time zone the person's device uses, such as "Asia/Karachi". */
export const viewerTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The short day of the Design's date rule: "Thu 18 Dec" (Design README, Voice and content).
 * Every screen formats days through here, so all dates read the same way.
 */
export function formatDay(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(new Date(iso));
}

/** A 24-hour clock time, "10:00", in the given zone or the person's own. */
export function formatTime(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(new Date(iso));
}

/**
 * The zone note after a time: "(your time)" when the time is in the person's own zone, otherwise
 * the zone's name, so a time shown for another place is never mistaken for local time.
 */
export function zoneNote(timeZone?: string): string {
  return !timeZone || timeZone === viewerTimeZone() ? '(your time)' : `(${timeZone} time)`;
}

/** Dates always show the zone the user sees: "Thu 18 Dec, 10:00 (your time)". */
export function formatDateTime(iso: string, timeZone?: string): string {
  return `${formatDay(iso, timeZone)}, ${formatTime(iso, timeZone)} ${zoneNote(timeZone)}`;
}

/**
 * A calendar date the API sends as `YYYY-MM-DD` (a due date, a release day), shown as "15 Dec".
 * It is the same day wherever the reader is, so it is read in UTC.
 */
export function formatCalendarDay(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));
}

/** A full date without a time, such as a deadline, with the year: "Tue, 22 Dec 2026". */
export function formatDate(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

/** A month and year, "December 2026" or with `short` "Dec 2026", read in UTC. */
export function formatMonthYear(iso: string, month: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat('en-GB', { month, year: 'numeric', timeZone: 'UTC' }).format(
    new Date(iso),
  );
}

/**
 * Currencies whose minor unit is not 2 decimals (ISO 4217). Intl answers with display habits
 * instead (0 for IQD), which would show amounts 1000 times too large.
 * TODO(M1-44): take the exponent from the API (ref.currencies.minor_unit_exponent).
 */
const EXPONENTS: Record<string, number> = {
  ...Object.fromEntries(
    'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'
      .split(' ')
      .map((c) => [c, 0]),
  ),
  ...Object.fromEntries('BHD IQD JOD KWD LYD OMR TND'.split(' ').map((c) => [c, 3])),
  CLF: 4,
  UYW: 4,
};
const decimalsOf = (currency: string): number => EXPONENTS[currency] ?? 2;

/**
 * Money always carries its currency code. It arrives as whole minor units in a decimal string and is
 * never turned into a floating point number (AGENTS.md section 4, CMS-FIN-03).
 */
export function formatMinor(minor: string, currency: string): string {
  // A malformed amount shows as a dash instead of taking the page down.
  if (!/^-?\d+$/.test(minor)) return '—';
  const value = BigInt(minor);
  const places = decimalsOf(currency);
  const scale = 10n ** BigInt(places);
  const abs = value < 0n ? -value : value;
  const fraction = (abs % scale).toString().padStart(places, '0');
  const whole = (abs / scale).toLocaleString('en-US');
  const shown = places > 0 && BigInt(fraction) !== 0n ? `.${fraction}` : '';
  return `${currency} ${value < 0n ? '-' : ''}${whole}${shown}`;
}

/** A count with thousands separators: 18420 reads "18,420". */
export const formatCount = (n: number): string => n.toLocaleString('en-US');

/** Rates travel as whole basis points: 1500 is 15%. */
export const formatPercentBp = (bp: number): string => `${bp / 100}%`;

/**
 * A calendar day (`2026-12-28`) as the Design writes a deadline in running text: "28 December".
 * The day is read in UTC, so it is the same day wherever the person is.
 */
export function formatDayMonth(day: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${day.slice(0, 10)}T00:00:00Z`));
}

/** A calendar day as a table date, "15 Oct 2026", read in UTC. */
export function formatTableDate(day: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day.slice(0, 10)}T00:00:00Z`));
}

/** A calendar day as a short phone date, "28 Dec", read in UTC. */
export function formatShortDay(day: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${day.slice(0, 10)}T00:00:00Z`));
}

/** The plural name of a currency, "Pakistani rupees", for a sentence such as "Amounts in ...". */
export function currencyName(currency: string): string {
  try {
    const parts = new Intl.NumberFormat('en', {
      style: 'currency',
      currency,
      currencyDisplay: 'name',
    }).formatToParts(2);
    return parts.find((p) => p.type === 'currency')?.value ?? currency;
  } catch {
    return currency;
  }
}

/** Today's date as the home page heads it: "Monday 21 December" on a desk, "Mon 21 Dec" on a phone. */
export function formatToday(now: Date, short = false): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: short ? 'short' : 'long',
    day: 'numeric',
    month: short ? 'short' : 'long',
  })
    .format(now)
    .replace(',', '');
}
