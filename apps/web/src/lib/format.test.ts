import {
  currencyName,
  formatDayMonth,
  formatShortDay,
  formatTableDate,
  formatDate,
  formatDateTime,
  formatDay,
  formatMinor,
  formatPercentBp,
  formatTime,
  viewerTimeZone,
} from './format';

describe('format', () => {
  it('CMS-FIN-03: writes a 2-decimal currency from minor units', () => {
    expect(formatMinor('8500000', 'PKR')).toBe('PKR 85,000');
    expect(formatMinor('8500050', 'PKR')).toBe('PKR 85,000.50');
  });
  it('CMS-FIN-03: uses 3 decimals for JOD', () => {
    expect(formatMinor('1234567', 'JOD')).toBe('JOD 1,234.567');
  });
  it('CMS-FIN-03: uses no decimals for JPY', () => {
    expect(formatMinor('1500', 'JPY')).toBe('JPY 1,500');
  });
  it('CMS-FIN-03: keeps every digit above 2^53 and the sign of small negatives', () => {
    expect(formatMinor('900719925474099312', 'PKR')).toBe('PKR 9,007,199,254,740,993.12');
    expect(formatMinor('-5', 'PKR')).toBe('PKR -0.05');
  });
  it('CMS-FIN-03: shows a dash for a malformed amount', () => {
    expect(formatMinor('1.5', 'PKR')).toBe('—');
    expect(formatMinor('', 'PKR')).toBe('—');
  });
  it('writes basis points as a percentage', () => {
    expect(formatPercentBp(1500)).toBe('15%');
    expect(formatPercentBp(1250)).toBe('12.5%');
  });
  it('writes dates in the Design format with the zone note', () => {
    // In the person's own zone the note says "your time".
    const own = viewerTimeZone();
    expect(formatDateTime('2026-12-18T10:00:00Z', own)).toMatch(
      /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2} \(your time\)$/,
    );
    expect(formatDateTime('2026-12-18T10:00:00Z')).toMatch(/\(your time\)$/);
  });
  it("names a zone that is not the person's own", () => {
    const zone = viewerTimeZone() === 'Asia/Karachi' ? 'Asia/Dubai' : 'Asia/Karachi';
    const hour = zone === 'Asia/Karachi' ? '15:00' : '14:00';
    expect(formatDateTime('2026-12-18T10:00:00Z', zone)).toBe(`Fri 18 Dec, ${hour} (${zone} time)`);
  });
  it('writes the short day and the 24-hour time on their own', () => {
    expect(formatDay('2026-12-18T10:00:00Z', 'UTC')).toBe('Fri 18 Dec');
    expect(formatTime('2026-12-18T21:05:00Z', 'UTC')).toBe('21:05');
  });
  it('writes a deadline with its year', () => {
    expect(formatDate('2026-12-22T10:00:00Z', 'UTC')).toBe('Tue, 22 Dec 2026');
  });
});

it('CMS-FIN-03: uses ISO 4217 decimals where Intl differs', () => {
  expect(formatMinor('1500', 'IQD')).toBe('IQD 1.500');
  expect(formatMinor('150', 'LBP')).toBe('LBP 1.50');
});

describe('day formats for the fees screens', () => {
  it('writes a deadline day as "28 December"', () => {
    expect(formatDayMonth('2026-12-28')).toBe('28 December');
  });
  it('writes a table date as "15 Oct 2026"', () => {
    expect(formatTableDate('2026-10-15')).toBe('15 Oct 2026');
  });
  it('writes a phone date as "28 Dec"', () => {
    expect(formatShortDay('2026-12-28')).toBe('28 Dec');
  });
  it('names the currency in the plural', () => {
    expect(currencyName('PKR')).toBe('Pakistani rupees');
  });
});
