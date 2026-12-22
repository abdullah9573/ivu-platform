import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// The teach-out step of the enrollment gate (Milestone 1 task 21; HEF-12;
// milestone Decisions 37 and 44; the step the task 16 gate left to task 21). The gate
// calls it, in a transaction of its own (D9), for the franchise that
// governs the enrolling tenant, and only for new enrolments: a shortfall
// never touches existing students' access (FMS-08, REG-06). The definer
// franchise.teach_out_refusal() reads the funding for any caller and
// answers a code only.

/** Every refusal of the teach-out step, as a fixed code. */
export const TEACH_OUT_REFUSAL_CODES = [
  'franchise.teach_out_unfunded',
  'franchise.teach_out_recheck_overdue',
] as const;

/** Why the teach-out step refuses an enrolment. */
export type TeachOutRefusalCode = (typeof TEACH_OUT_REFUSAL_CODES)[number];

/**
 * Null when the franchise's teach-out is funded now (the latest decided
 * funding check of its current plan is sufficient) and no funding re-check
 * has waited more than 14 days unanswered, else the refusal. An
 * unknown answer is a refusal (fail closed).
 */
export async function teachOutRefusal(
  tx: ContextTransaction,
  franchiseId: string,
): Promise<TeachOutRefusalCode | null> {
  const result = await tx.execute<{ refusal: string | null }>(
    sql`SELECT franchise.teach_out_refusal(${franchiseId}::uuid) AS refusal`,
  );
  const row = result.rows[0];
  if (row === undefined) return 'franchise.teach_out_unfunded';
  if (row.refusal === null) return null;
  return (TEACH_OUT_REFUSAL_CODES as readonly string[]).includes(row.refusal)
    ? (row.refusal as TeachOutRefusalCode)
    : 'franchise.teach_out_unfunded';
}
