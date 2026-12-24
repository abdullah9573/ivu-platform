import {
  CREATE_THEN_CHECK_WINDOW_MS,
  allowedLeadActions,
  isCreateThenCheck,
  maskPhone,
  statusAfter,
} from './lead-rules.js';

// The lead rules the API applies before the database guard (Milestone 1
// task 23; OPS-02; threat model PG-12). The database guard
// (admissions.guard_lead_change_v2()) is the wall; these keep the answers and
// the allowed actions the screens show in line with it.

describe('lead status steps (OPS-02)', () => {
  it('allows only the counsellor steps of the guard', () => {
    expect(statusAfter('new', 'contacted')).toBe('contacted');
    expect(statusAfter('contacted', 'qualified')).toBe('qualified');
    for (const from of ['new', 'contacted', 'qualified'] as const) {
      expect(statusAfter(from, 'lost')).toBe('lost');
    }
  });

  it('refuses steps that skip first contact or leave a closed or converted lead', () => {
    expect(statusAfter('new', 'qualified')).toBeUndefined();
    expect(statusAfter('qualified', 'contacted')).toBeUndefined();
    for (const from of ['lost', 'converted'] as const) {
      for (const step of ['contacted', 'qualified', 'lost'] as const) {
        expect(statusAfter(from, step)).toBeUndefined();
      }
    }
  });

  it('offers the duplicate check only after first contact (PG-12)', () => {
    expect(allowedLeadActions('new')).toEqual(['contacted', 'lost']);
    expect(allowedLeadActions('contacted')).toEqual(['qualified', 'lost', 'check-duplicate']);
    expect(allowedLeadActions('qualified')).toEqual(['lost', 'check-duplicate']);
    for (const status of ['lost', 'converted'] as const) {
      expect(allowedLeadActions(status)).toEqual([]);
    }
  });
});

describe('phone masking', () => {
  it('shows only the first three and last two characters', () => {
    expect(maskPhone('+10000000042')).toBe('+10•••••••42');
    expect(maskPhone(null)).toBeNull();
  });
});

describe('create-then-check alert (PG-12)', () => {
  it('flags a check within the window after the lead was created, using the injected clock', () => {
    const created = new Date('2026-12-22T10:00:00Z');
    expect(isCreateThenCheck(created, new Date(created.getTime() + 60_000))).toBe(true);
    expect(
      isCreateThenCheck(created, new Date(created.getTime() + CREATE_THEN_CHECK_WINDOW_MS)),
    ).toBe(false);
  });
});
