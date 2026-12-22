import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// The agreement half of the enrollment gate (Milestone 1 task 20; FMS-02,
// FMS-03, FMS-06; the task 16 gate's TODO(M1-20)). The gate calls it, in a
// transaction of its own (D9), for the franchise whose agreement governs
// the selling tenant (core.governing_franchise_id()). The definer
// franchise.agreement_refusal() reads the agreement for any caller and
// answers a code only.

/** Every refusal of the agreement step, as a fixed code. */
export const AGREEMENT_REFUSAL_CODES = [
  'franchise.agreement_missing',
  'franchise.agreement_expired',
  'franchise.program_not_in_agreement',
  'franchise.delivery_mode_not_permitted',
  'franchise.territory_not_granted',
  'franchise.online_recruitment_not_permitted',
] as const;

/** Why the agreement refuses a sale or enrollment. */
export type AgreementRefusalCode = (typeof AGREEMENT_REFUSAL_CODES)[number];

/**
 * Why the franchise may not sell or enrol this program here now under its
 * agreement, or null. An unknown answer is a refusal (fail closed).
 */
export async function agreementRefusal(
  tx: ContextTransaction,
  input: {
    readonly franchiseId: string;
    readonly programId: string;
    readonly deliveryCountryCode: string;
    readonly deliveryMode: string;
    readonly location: { readonly type: string; readonly ref: string };
  },
): Promise<AgreementRefusalCode | null> {
  const result = await tx.execute<{ refusal: string | null }>(
    sql`SELECT franchise.agreement_refusal(${input.franchiseId}::uuid, ${input.programId}::uuid,
                 ${input.deliveryCountryCode}, ${input.deliveryMode}, ${input.location.type},
                 ${input.location.ref}) AS refusal`,
  );
  const row = result.rows[0];
  if (row === undefined) return 'franchise.agreement_missing';
  if (row.refusal === null) return null;
  return (AGREEMENT_REFUSAL_CODES as readonly string[]).includes(row.refusal)
    ? (row.refusal as AgreementRefusalCode)
    : 'franchise.agreement_missing';
}
