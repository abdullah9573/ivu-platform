import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// The safeguarding case alerts the email job reads (Milestone 1 task 45;
// IDs only).

/** One safeguarding case alert, as the email job reads it (IDs only). */
export interface SafeguardingCaseAlert {
  readonly alertId: string;
  readonly caseId: string;
  readonly recipientPersonId: string;
  /** True while the recipient still has the case and still handles cases. */
  readonly recipientCurrent: boolean;
}

/** Reads a safeguarding case alert through its definer; undefined for an unknown alert. */
export async function readSafeguardingCaseAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<SafeguardingCaseAlert | undefined> {
  const result = await tx.execute<{
    ticket_id_out: string;
    recipient_person_id_out: string;
    recipient_current_out: boolean;
  }>(
    sql`SELECT ticket_id_out::text AS ticket_id_out,
               recipient_person_id_out::text AS recipient_person_id_out, recipient_current_out
          FROM services.safeguarding_case_alert(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        alertId,
        caseId: row.ticket_id_out,
        recipientPersonId: row.recipient_person_id_out,
        recipientCurrent: row.recipient_current_out,
      };
}
