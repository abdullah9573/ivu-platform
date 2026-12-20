/** Dates always show the zone the user sees: "Thu 18 Dec, 10:00 (your time)". */
export function formatDateTime(iso: string, timeZone?: string): string {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(d);
  return `${date}, ${time} (your time)`;
}

/** A full date without a time, such as a deadline. */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));
}

/**
 * Currencies whose minor unit is not 2 decimals (ISO 4217). Intl answers with display habits
 * instead (0 for IQD), which would show amounts 1000 times too large.
 * TODO(M1-37): take the exponent from the API (ref.currencies.minor_unit_exponent).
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

/** Rates travel as whole basis points: 1500 is 15%. */
export const formatPercentBp = (bp: number): string => `${bp / 100}%`;
