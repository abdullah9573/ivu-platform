import { NotFoundException } from '@nestjs/common';
import type { MyTicketDetail, MyTicketPage, TicketMessageCreated } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { correlation, iso } from '../../shared/application/services-common.js';
import {
  decryptText,
  encryptText,
  selfContext,
  type HelpdeskOutcomeOf,
  type SelfHelpdeskWrite,
  type TicketPageRequest,
} from './helpdesk-access.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';
import {
  messageWrite,
  mySummary,
  pageOf,
  ticketColumns,
  ticketKey,
  type TicketRow,
} from './ticket-rows.js';

// The requester's own tickets: the list, a ticket with its messages, a new
// message and the withdrawal (Milestone 1 task 55).

/** The requester's own tickets, newest first (audited). */
export async function listMyTickets(
  db: Database,
  personId: string,
  page: TicketPageRequest,
): Promise<MyTicketPage> {
  return mapped(() =>
    withTransactionContext(db, selfContext(personId), async (tx) => {
      const result = await tx.execute<TicketRow>(
        sql`SELECT ${ticketColumns('t.')}
              FROM services.my_tickets(${page.limit + 1}::integer, ${page.beforeId ?? null}::uuid,
                                       ${correlation()}::uuid) t`,
      );
      return pageOf(result.rows, page.limit, mySummary);
    }),
  );
}

interface MyMessageRow extends TicketRow {
  message_id_out: string;
  author_role_out: 'requester' | 'staff';
  body_enc_out: Buffer;
  message_created_at_out: Date | string;
}

/** One own ticket with every message decrypted for its requester (audited). */
export async function readMyTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
  ticketId: string,
): Promise<MyTicketDetail> {
  const rows = await mapped(() =>
    withTransactionContext(db, selfContext(personId), async (tx) => {
      const result = await tx.execute<MyMessageRow>(
        sql`SELECT ${ticketColumns('(r.ticket).')}, r.message_id_out::text AS message_id_out,
                   r.author_role_out, r.body_enc_out, r.message_created_at_out
              FROM services.my_ticket(${ticketId}::uuid, ${correlation()}::uuid) r`,
      );
      return result.rows;
    }),
  );
  const first = rows[0];
  if (first === undefined) throw new NotFoundException();
  const messages = [];
  for (const row of rows) {
    messages.push({
      id: row.message_id_out,
      from: row.author_role_out,
      text: await decryptText(keyStore, personId, first.dek_id, row.body_enc_out),
      createdAt: iso(row.message_created_at_out),
    });
  }
  return { ...mySummary(first), appealOfTicketId: first.related_ticket_id, messages };
}

/** The requester's message on their own open ticket. */
export async function addMyTicketMessage(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SelfHelpdeskWrite,
  ticketId: string,
  text: string,
): Promise<HelpdeskOutcomeOf<TicketMessageCreated>> {
  const context = selfContext(write.personId);
  const dekId = await ticketKey(db, context, ticketId, null, 'requester');
  const body = await encryptText(keyStore, dekId, text);
  const { outcome, id } = await messageWrite(
    db,
    context,
    write.idempotency,
    HQ_TENANT_ID,
    write.personId,
    sql`SELECT services.add_my_ticket_message(${ticketId}::uuid, ${body}::bytea,
                                              ${correlation()}::uuid)::text AS message_id`,
  );
  return { outcome, body: { id, ticketId } };
}

/** The requester withdraws their own open ticket. */
export async function withdrawMyTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SelfHelpdeskWrite,
  ticketId: string,
  rowVersion: number,
): Promise<HelpdeskOutcomeOf<MyTicketDetail>> {
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(write.personId),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: write.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT services.withdraw_my_ticket(${ticketId}::uuid, ${rowVersion}::integer,
                                                 ${correlation()}::uuid)`,
        );
        return {
          result: { statusCode: 200, resourceType: 'services.ticket', resourceId: ticketId },
          value: ticketId,
        };
      },
      { keySchema: 'services' },
    ),
  );
  return { outcome, body: await readMyTicket(db, keyStore, write.personId, ticketId) };
}
