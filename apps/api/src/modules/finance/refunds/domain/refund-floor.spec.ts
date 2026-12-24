import { belowRefundFloor } from './refund-floor.js';

// The refund rule floor (Milestone 2 task 6; Decisions 36; REG-06).

describe('belowRefundFloor (M2-6)', () => {
  it('accepts the pilot default and anything kinder', () => {
    expect(belowRefundFloor(10_000, 2_500)).toBe(false);
    expect(belowRefundFloor(10_000, 5_000)).toBe(false);
  });

  it('refuses less before the term or a shorter pro-rata share', () => {
    expect(belowRefundFloor(9_999, 2_500)).toBe(true);
    expect(belowRefundFloor(10_000, 2_499)).toBe(true);
    expect(belowRefundFloor(0, 0)).toBe(true);
  });
});
