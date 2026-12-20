import { formatMinor, formatDateTime, formatPercentBp } from './format';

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
  it('writes dates with the zone note', () => {
    expect(formatDateTime('2026-12-18T10:00:00Z', 'UTC')).toBe('Fri 18 Dec, 10:00 (your time)');
  });
});

it('CMS-FIN-03: uses ISO 4217 decimals where Intl differs', () => {
  expect(formatMinor('1500', 'IQD')).toBe('IQD 1.500');
  expect(formatMinor('150', 'LBP')).toBe('LBP 1.50');
});
