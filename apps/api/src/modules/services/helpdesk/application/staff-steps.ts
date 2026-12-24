import type { CaseHandedOver, TicketOutcome, TicketReferred } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { correlation } from '../../shared/application/services-common.js';
import {
  caseWaits,
  seatContext,
  seatTenant,
  type HelpdeskOutcomeOf,
  type HelpdeskWrite,
  type StaffSeat,
  type StaffStepResult,
} from './helpdesk-access.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';
import { readStaffTicket } from './staff-tickets.js';

// The staff steps on a ticket: assign, refer, close and hand over
// (Milestone 1 task 55; CMS-SVC-02).

/** One staff step in its idempotent transaction. */
async function staffStep<V>(
  db: Database,
  write: HelpdeskWrite,
  seat: StaffSeat,
  ticketId: string,
  work: (tx: ContextTransaction) => Promise<V>,
): Promise<{ outcome: IdempotentOutcome<V>; tenantId: string }> {
  const context = seatContext(write.caller, seat);
  const tenantId = context.tenantIds[0]!;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId, principalId: write.caller.personId },
      async (tx) => ({
        result: { statusCode: 200, resourceType: 'services.ticket', resourceId: ticketId },
        value: await work(tx),
      }),
      { keySchema: 'services' },
    ),
  );
  return { outcome, tenantId };
}

/** An agent gives a ticket of their queue to an agent of the same queue, or to nobody. */
export async function assignTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: HelpdeskWrite,
  tenantId: string,
  ticketId: string,
  body: { readonly assigneePersonId: string | null; readonly rowVersion: number },
): Promise<StaffStepResult> {
  const seat: StaffSeat = { role: 'agent', tenantId };
  const { outcome } = await staffStep(db, write, seat, ticketId, async (tx) => {
    await tx.execute(
      sql`SELECT services.assign_ticket(${tenantId}::uuid, ${ticketId}::uuid,
                                        ${body.assigneePersonId}::uuid,
                                        ${body.rowVersion}::integer, ${correlation()}::uuid)`,
    );
  });
  return { outcome, body: await readStaffTicket(db, keyStore, write.caller, seat, ticketId) };
}

/**
 * An agent refers a ticket to HQ, back to its franchise, or to a specialist.
 * The agent may no longer see it, so the answer says only where it went.
 */
export async function referTicket(
  db: Database,
  alert: AlertSink,
  write: HelpdeskWrite,
  tenantId: string,
  ticketId: string,
  body: { readonly to: TicketReferred['to']; readonly rowVersion: number },
): Promise<HelpdeskOutcomeOf<TicketReferred>> {
  const seat: StaffSeat = { role: 'agent', tenantId };
  const { outcome } = await staffStep(db, write, seat, ticketId, async (tx) => {
    const result = await tx.execute<{ routed_out: boolean }>(
      sql`SELECT routed_out FROM services.refer_ticket(${tenantId}::uuid, ${ticketId}::uuid,
                                                       ${body.to}, ${body.rowVersion}::integer,
                                                       ${correlation()}::uuid)`,
    );
    return { waiting: body.to === 'specialist' && result.rows[0]?.routed_out !== true };
  });
  if (!outcome.replayed && outcome.value.waiting) caseWaits(alert, ticketId);
  return { outcome, body: { ticketId, to: body.to } };
}

/** An agent or specialist closes a ticket they work with an outcome of its kind. */
export async function closeTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: HelpdeskWrite,
  seat: StaffSeat,
  ticketId: string,
  body: { readonly outcome: Exclude<TicketOutcome, 'withdrawn'>; readonly rowVersion: number },
): Promise<StaffStepResult> {
  const { outcome } = await staffStep(db, write, seat, ticketId, async (tx) => {
    await tx.execute(
      sql`SELECT services.close_ticket(${seatTenant(seat)}::uuid, ${ticketId}::uuid,
                                       ${body.outcome}, ${body.rowVersion}::integer,
                                       ${correlation()}::uuid)`,
    );
  });
  return { outcome, body: await readStaffTicket(db, keyStore, write.caller, seat, ticketId) };
}

/** The specialist who holds a case hands it to another current specialist. */
export async function handOverCase(
  db: Database,
  write: HelpdeskWrite,
  ticketId: string,
  personId: string,
): Promise<HelpdeskOutcomeOf<CaseHandedOver>> {
  const { outcome } = await staffStep(db, write, { role: 'specialist' }, ticketId, async (tx) => {
    await tx.execute(
      sql`SELECT services.hand_over_case(${ticketId}::uuid, ${personId}::uuid,
                                         ${correlation()}::uuid)`,
    );
  });
  return { outcome, body: { ticketId, personId } };
}
