// The floor of a franchise's refund rules (Milestone 2 task 6; milestone 1
// Decisions 36; decision log 2026-12-24, task 54 open question 4; REG-06):
// a rule version never refunds less than the pilot default, everything
// before the term and pro rata up to a quarter of the term. The database
// checks the same numbers (refund_rule_versions_floor).

/** The pilot default's share refunded before the term (basis points). */
export const PRE_TERM_REFUND_FLOOR_BP = 10_000;

/** The pilot default's share of the term the pro-rata refund lasts (basis points). */
export const PRO_RATA_UNTIL_FLOOR_BP = 2_500;

/** True when a proposed rule version would refund less than the floor. */
export function belowRefundFloor(preTermRefundBp: number, proRataUntilBp: number): boolean {
  return preTermRefundBp < PRE_TERM_REFUND_FLOOR_BP || proRataUntilBp < PRO_RATA_UNTIL_FLOOR_BP;
}
