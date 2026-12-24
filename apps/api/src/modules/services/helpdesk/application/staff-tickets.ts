import { NotFoundException } from '@nestjs/common';
import type {
  StaffTicketDetail,
  StaffTicketMessage,
  StaffTicketPage,
  TicketHistoryEntry,
  TicketMessageCreated,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { correlation, iso } from '../../shared/application/services-common.js';
import {
  decryptText,
  encryptText,
  seatContext,
  seatTenant,
  type HelpdeskCaller,
  type HelpdeskOutcomeOf,
  type HelpdeskWrite,
  type StaffSeat,
  type TicketPageRequest,
} from './helpdesk-access.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';
import {
  messageWrite,
  pageOf,
  staffSummary,
  ticketColumns,
  ticketKey,
  type TicketRow,
} from './ticket-rows.js';

// What agents and specialists read and reply (Milestone 1 task 55; D15).

/** An agent's queue or a specialist's cases, newest first (audited). */
export async function listStaffTickets(
  db: Database,
  caller: HelpdeskCaller,
  seat: StaffSeat,
  page: TicketPageRequest,
): Promise<StaffTicketPage> {
  return mapped(() =>
    withTransactionContext(db, seatContext(caller, seat), async (tx) => {
      const result = await tx.execute<TicketRow>(
        sql`SELECT ${ticketColumns('t.')}
              FROM services.staff_tickets(${seatTenant(seat)}::uuid, ${page.limit + 1}::integer,
                                          ${page.beforeId ?? null}::uuid,
                                          ${correlation()}::uuid) t`,
      );
      return pageOf(result.rows, page.limit, staffSummary);
    }),
  );
}

interface StaffRow extends TicketRow {
  row_kind_out: 'message' | 'event';
  row_id_out: string;
  person_id_out: string | null;
  code_out: string;
  extra_person_id_out: string | null;
  reason_out: string | null;
  body_enc_out: Buffer | null;
  row_created_at_out: Date | string;
}

/** The ticket's messages, decrypted for `personId`, and its history, each by time. */
async function messagesAndHistory(
  keyStore: PersonalDataKeyStore,
  personId: string,
  rows: readonly StaffRow[],
  dekId: string,
): Promise<{ messages: StaffTicketMessage[]; history: TicketHistoryEntry[] }> {
  const messages: StaffTicketMessage[] = [];
  const history: TicketHistoryEntry[] = [];
  for (const row of rows) {
    if (row.row_kind_out === 'message' && row.body_enc_out !== null && row.person_id_out !== null) {
      messages.push({
        id: row.row_id_out,
        authorPersonId: row.person_id_out,
        authorRole: row.code_out as StaffTicketMessage['authorRole'],
        text: await decryptText(keyStore, personId, dekId, row.body_enc_out),
        createdAt: iso(row.row_created_at_out),
      });
    } else if (row.row_kind_out === 'event') {
      history.push({
        id: row.row_id_out,
        event: row.code_out as TicketHistoryEntry['event'],
        actorPersonId: row.person_id_out,
        personId: row.extra_person_id_out,
        reasonCode: row.reason_out,
        createdAt: iso(row.row_created_at_out),
      });
    }
  }
  const byTime = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt);
  messages.sort(byTime);
  history.sort(byTime);
  return { messages, history };
}

/**
 * One ticket the caller works, with every message decrypted for them and
 * its history. The definer writes the read's audit event before it returns
 * the envelopes (D15).
 */
export async function readStaffTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: HelpdeskCaller,
  seat: StaffSeat,
  ticketId: string,
): Promise<StaffTicketDetail> {
  const rows = await mapped(() =>
    withTransactionContext(db, seatContext(caller, seat), async (tx) => {
      const result = await tx.execute<StaffRow>(
        sql`SELECT ${ticketColumns('(r.ticket).')}, r.row_kind_out, r.row_id_out::text AS row_id_out,
                   r.person_id_out::text AS person_id_out, r.code_out,
                   r.extra_person_id_out::text AS extra_person_id_out, r.reason_out,
                   r.body_enc_out, r.row_created_at_out
              FROM services.staff_ticket(${seatTenant(seat)}::uuid, ${ticketId}::uuid,
                                         ${correlation()}::uuid) r`,
      );
      return result.rows;
    }),
  );
  const first = rows[0];
  if (first === undefined) throw new NotFoundException();
  const { messages, history } = await messagesAndHistory(
    keyStore,
    caller.personId,
    rows,
    first.dek_id,
  );
  return {
    ...staffSummary(first),
    requesterPersonId: first.person_id,
    appealOfTicketId: first.related_ticket_id,
    messages,
    history,
  };
}

/** A staff reply on a ticket the caller works; the first one starts the first-response timer. */
export async function addStaffMessage(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: HelpdeskWrite,
  seat: StaffSeat,
  ticketId: string,
  text: string,
): Promise<HelpdeskOutcomeOf<TicketMessageCreated>> {
  const context = seatContext(write.caller, seat);
  const dekId = await ticketKey(db, context, ticketId, seatTenant(seat), seat.role);
  const body = await encryptText(keyStore, dekId, text);
  const { outcome, id } = await messageWrite(
    db,
    context,
    write.idempotency,
    context.tenantIds[0]!,
    write.caller.personId,
    sql`SELECT services.add_staff_message(${seatTenant(seat)}::uuid, ${ticketId}::uuid,
                                          ${body}::bytea, ${correlation()}::uuid)::text
               AS message_id`,
  );
  return { outcome, body: { id, ticketId } };
}
