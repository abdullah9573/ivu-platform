import type { SessionDateKind } from '@ivu/contracts';
import {
  SESSION_DATE_KINDS,
  StructureError,
  sessionDatesInOrder,
  structureErrorOf,
} from './structure-rules.js';

// The academic structure's rules without a database (Milestone 1 task 22;
// CMS-SIS-03).

function dates(entries: readonly (readonly [SessionDateKind, string])[]) {
  return new Map(entries.map(([kind, at]) => [kind, new Date(at)] as const));
}

describe('session key dates (task 22, CMS-SIS-03)', () => {
  it('accepts an ordered set and a partial set', () => {
    expect(
      sessionDatesInOrder(
        dates([
          ['registration_open', '2027-08-01T00:00:00Z'],
          ['registration_close', '2027-09-10T00:00:00Z'],
          ['add_deadline', '2027-09-14T00:00:00Z'],
          ['drop_deadline', '2027-09-21T00:00:00Z'],
          ['census', '2027-10-01T00:00:00Z'],
          ['withdraw_with_w', '2027-11-01T00:00:00Z'],
          ['last_withdrawal', '2027-11-15T00:00:00Z'],
          ['grades_due', '2028-01-10T00:00:00Z'],
          ['grade_release', '2028-01-20T00:00:00Z'],
          ['conferral', '2028-02-01T00:00:00Z'],
        ]),
      ),
    ).toBe(true);
    expect(sessionDatesInOrder(dates([['drop_deadline', '2027-09-21T00:00:00Z']]))).toBe(true);
    expect(sessionDatesInOrder(new Map())).toBe(true);
  });

  it('refuses a drop deadline before the add deadline', () => {
    expect(
      sessionDatesInOrder(
        dates([
          ['add_deadline', '2027-09-21T00:00:00Z'],
          ['drop_deadline', '2027-09-14T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
  });

  it('refuses a census before the drop deadline and a release before grades are due', () => {
    expect(
      sessionDatesInOrder(
        dates([
          ['drop_deadline', '2027-10-02T00:00:00Z'],
          ['census', '2027-10-01T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
    expect(
      sessionDatesInOrder(
        dates([
          ['grades_due', '2028-01-20T00:00:00Z'],
          ['grade_release', '2028-01-10T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
  });

  it('needs an open registration window, but allows equal add and drop deadlines', () => {
    const same = '2027-09-01T00:00:00Z';
    expect(
      sessionDatesInOrder(
        dates([
          ['registration_open', same],
          ['registration_close', same],
        ]),
      ),
    ).toBe(false);
    expect(
      sessionDatesInOrder(
        dates([
          ['add_deadline', same],
          ['drop_deadline', same],
        ]),
      ),
    ).toBe(true);
  });

  it('checks the outer dates when the middle one is not set', () => {
    expect(
      sessionDatesInOrder(
        dates([
          ['add_deadline', '2027-10-05T00:00:00Z'],
          ['census', '2027-10-01T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
    expect(
      sessionDatesInOrder(
        dates([
          ['add_deadline', '2027-11-05T00:00:00Z'],
          ['withdraw_with_w', '2027-11-01T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
    expect(
      sessionDatesInOrder(
        dates([
          ['grades_due', '2028-02-05T00:00:00Z'],
          ['conferral', '2028-02-01T00:00:00Z'],
        ]),
      ),
    ).toBe(false);
  });

  it('lists every key date once', () => {
    expect(new Set(SESSION_DATE_KINDS).size).toBe(10);
  });
});

describe('structure refusals (task 22, PG-8)', () => {
  it('maps a sis trigger message to its fixed code and nothing else', () => {
    const database = Object.assign(new Error('sis.deadline_after_session: applications close'), {
      code: '23514',
    });
    const wrapped = new Error('Failed query', { cause: database });
    expect(structureErrorOf(wrapped)?.code).toBe('sis.deadline_after_session');
    expect(structureErrorOf(new Error('sis.unknown_code: x'))).toBeUndefined();
    expect(structureErrorOf(new Error('finance.code_taken: x'))).toBeUndefined();
    expect(structureErrorOf(new StructureError('sis.code_taken'))?.code).toBe('sis.code_taken');
  });
});
