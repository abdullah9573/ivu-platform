import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// Asking for a person's offboarding (OPS-05; decision log 2026-12-19, task
// 12 review R2-S3; Milestone 0 task 14). core.request_offboarding() runs in
// the caller's own transaction (the context person is the administrator,
// from the verified principal): it checks their `core.person.offboard`
// permission there, writes the request row with them as the actor, its
// audit event and the `core.offboarding.requested` outbox event. The
// worker's offboarding job runs from that event and reads the actor from
// the request row, never from the queue payload; the database checks the
// actor's grants again when the job runs. The HTTP route that calls this is
// POST /v1/tenants/{tenantId}/persons/{personId}/offboarding (Milestone 1
// task 3, staff-offboarding.ts).

/** A reason code such as `contract_ended`: no free text (threat model AUD-5). */
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Thrown for a malformed person id or reason code before any database call. */
export class OffboardingRequestError extends Error {
  override readonly name = 'OffboardingRequestError';
}

/**
 * Requests the offboarding of `personId` as the transaction's context
 * person; returns the request id (the pending one if a request is open).
 */
export async function requestOffboarding(
  tx: ContextTransaction,
  input: { readonly personId: string; readonly reasonCode: string },
): Promise<string> {
  if (!UUID.test(input.personId)) throw new OffboardingRequestError('identity.person_id_invalid');
  if (!REASON.test(input.reasonCode)) throw new OffboardingRequestError('identity.reason_invalid');
  const result = await tx.execute<{ id: string }>(
    sql`SELECT core.request_offboarding(${input.personId}::uuid, ${input.reasonCode})::text AS id`,
  );
  return result.rows[0]!.id;
}
