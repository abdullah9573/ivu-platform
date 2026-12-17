import { createUuidV7, isValidCorrelationId, parseClientRequestId } from './correlation-id.js';

// 2026-01-02T03:04:05.678Z, fixed so the test never depends on the real time.
const FIXED_TIME_MS = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const fixedClock = { now: () => FIXED_TIME_MS };
const zeroRandom = (bytes: Uint8Array): Uint8Array => bytes.fill(0);

describe('createUuidV7', () => {
  it('builds an RFC 9562 version 7 UUID with the clock time in its first 48 bits', () => {
    const id = createUuidV7(fixedClock, zeroRandom);

    expect(id).toBe('019b7ca9-8f2e-7000-8000-000000000000');
    expect(Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)).toBe(FIXED_TIME_MS);
  });

  it('produces different values for the same millisecond', () => {
    const first = createUuidV7(fixedClock);
    const second = createUuidV7(fixedClock);

    expect(first).not.toBe(second);
    expect(isValidCorrelationId(first)).toBe(true);
    expect(isValidCorrelationId(second)).toBe(true);
  });
});

describe('isValidCorrelationId', () => {
  it.each([
    '019b7c8b-0aae-7000-8000-000000000000',
    '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b',
    '6F1C2A34-5B6D-4E7F-8A9B-0C1D2E3F4A5B',
  ])('accepts a UUID (%s)', (value) => {
    expect(isValidCorrelationId(value)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['free text', 'hello'],
    ['too long', '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b0'],
    ['no dashes', '6f1c2a345b6d4e7f8a9b0c1d2e3f4a5b'],
    ['braces', '{6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b}'],
    ['log injection', '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b\n{"level":60}'],
    ['nil UUID', '00000000-0000-0000-0000-000000000000'],
    ['version 0', '6f1c2a34-5b6d-0e7f-8a9b-0c1d2e3f4a5b'],
    ['wrong variant', '6f1c2a34-5b6d-4e7f-0a9b-0c1d2e3f4a5b'],
  ])('rejects %s', (_label, value) => {
    expect(isValidCorrelationId(value)).toBe(false);
  });
});

describe('parseClientRequestId (NFR-10, owner decision 2026-12-17)', () => {
  it('keeps a valid incoming x-request-id as the client ID, in lower case', () => {
    expect(parseClientRequestId('6F1C2A34-5B6D-4E7F-8A9B-0C1D2E3F4A5B')).toEqual({
      clientRequestId: '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b',
      rejected: false,
    });
  });

  it('reports nothing when no x-request-id is sent', () => {
    expect(parseClientRequestId(undefined)).toEqual({
      clientRequestId: undefined,
      rejected: false,
    });
  });

  it.each([
    ['not a UUID', 'abc'],
    ['empty', ''],
    [
      'sent twice',
      ['6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b', '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5c'],
    ],
  ])('drops the header and marks it rejected when it is %s', (_label, header) => {
    expect(parseClientRequestId(header)).toEqual({ clientRequestId: undefined, rejected: true });
  });
});
