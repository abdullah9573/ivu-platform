import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  MyTicketSummary,
  StaffTicketSummary,
  TicketKind,
  TicketOutcome,
  TicketPriority,
  TicketStatus,
  TicketTopic,
} from '@ivu/contracts';
import { sql, type SQL } from 'drizzle-orm';
import {
  encodeIdCursor,
  executeIdempotent,
  withTransactionContext,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { iso, isoOrNull } from '../../shared/application/services-common.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';

// The ticket rows the definers return, their views, and the two steps the
// requester and staff share: the ticket's key and a message write
// (Milestone 1 task 55).

/** The ticket columns every read selects, from a row expression such as `t.` or `(r.ticket).`. */
export function ticketColumns(row: string): SQL {
  return sql.raw(
    [
      'id::text AS id',
      'tenant_id::text AS tenant_id',
      'handling_tenant_id::text AS handling_tenant_id',
      'kind',
      'topic',
      'priority',
      'status',
      'sensitive',
      'about_tenant_id::text AS about_tenant_id',
      'assigned_to::text AS assigned_to',
      'outcome',
      'created_at',
      'closed_at',
      'row_version',
      'first_response_due_at',
      'resolution_due_at',
      'first_responded_at',
      'person_id::text AS person_id',
      'related_ticket_id::text AS related_ticket_id',
      'dek_id::text AS dek_id',
    ]
      .map((column) => `${row}${column}`)
      .join(', '),
  );
}

/** One ticket as the definers return it. */
export interface TicketRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  handling_tenant_id: string;
  kind: TicketKind;
  topic: TicketTopic;
  priority: TicketPriority;
  status: TicketStatus;
  sensitive: boolean;
  about_tenant_id: string | null;
  assigned_to: string | null;
  outcome: TicketOutcome | null;
  created_at: Date | string;
  closed_at: Date | string | null;
  row_version: number | string;
  first_response_due_at: Date | string;
  resolution_due_at: Date | string;
  first_responded_at: Date | string | null;
  person_id: string;
  related_ticket_id: string | null;
  dek_id: string;
}

/** The requester's summary of a ticket. */
export function mySummary(row: TicketRow): MyTicketSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    kind: row.kind,
    topic: row.topic,
    priority: row.priority,
    status: row.status,
    sensitive: row.sensitive,
    outcome: row.outcome,
    createdAt: iso(row.created_at),
    closedAt: isoOrNull(row.closed_at),
    rowVersion: Number(row.row_version),
    firstResponseDueAt: iso(row.first_response_due_at),
    resolutionDueAt: iso(row.resolution_due_at),
    firstRespondedAt: isoOrNull(row.first_responded_at),
  };
}

/** The staff summary of a ticket: the requester's plus routing. */
export function staffSummary(row: TicketRow): StaffTicketSummary {
  return {
    ...mySummary(row),
    handlingTenantId: row.handling_tenant_id,
    aboutTenantId: row.about_tenant_id,
    assignedToPersonId: row.assigned_to,
  };
}

/** One keyset page from `limit + 1` rows. */
export function pageOf<T>(
  rows: readonly TicketRow[],
  limit: number,
  map: (row: TicketRow) => T,
): { items: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(map),
    nextCursor: rows.length > limit && last !== undefined ? encodeIdCursor(last.id) : null,
  };
}

/** The data key of a ticket the caller may write on (404 otherwise). */
export async function ticketKey(
  db: Database,
  context: TransactionContext,
  ticketId: string,
  tenantId: string | null,
  role: 'requester' | 'agent' | 'specialist',
): Promise<string> {
  const dekId = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ dek_id: string | null }>(
        sql`SELECT services.helpdesk_ticket_key(${ticketId}::uuid, ${tenantId}::uuid,
                                                ${role})::text AS dek_id`,
      );
      return result.rows[0]?.dek_id ?? null;
    }),
  );
  if (dekId === null) throw new NotFoundException();
  return dekId;
}

/** The id a message write created, or replayed. */
export async function messageWrite(
  db: Database,
  context: TransactionContext,
  idempotency: IdempotencyRequest,
  keyTenant: string,
  personId: string,
  statement: SQL,
): Promise<{ outcome: IdempotentOutcome<unknown>; id: string }> {
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...idempotency, tenantId: keyTenant, principalId: personId },
      async (tx) => {
        const result = await tx.execute<{ message_id: string }>(statement);
        const id = result.rows[0]!.message_id;
        return {
          result: { statusCode: 201, resourceType: 'services.ticket_message', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'services' },
    ),
  );
  const id = outcome.replayed ? outcome.result.resourceId : outcome.value;
  if (id === null) throw new ConflictException({ code: 'services.retry' });
  return { outcome, id };
}
