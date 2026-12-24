import { ConflictException, NotFoundException } from '@nestjs/common';
import type { MyTicketDetail } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  withTransactionContext,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { correlation, keyUsed } from '../../shared/application/services-common.js';
import {
  caseWaits,
  encryptText,
  tenantContext,
  type HelpdeskCaller,
  type HelpdeskOutcomeOf,
  type HelpdeskWrite,
  type OpenTicketInput,
  type SelfHelpdeskWrite,
} from './helpdesk-access.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';
import { readMyTicket } from './my-tickets.js';

// Opening a ticket, by franchise staff or a signed-in student or applicant
// (Milestone 1 task 55, Milestone 2 task 2; CMS-SVC-02).

/** The ticket's key and its first message, sealed before the definer runs. */
interface Envelope {
  readonly dekId: string;
  readonly body: Buffer;
}

/**
 * The caller, the input and the per-person limit, checked in a transaction
 * of their own before any data key exists (task 45 pattern).
 */
async function checkOpenTicket(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  self: boolean,
  input: OpenTicketInput,
): Promise<void> {
  await mapped(() =>
    withTransactionContext(db, context, (tx) =>
      tx.execute(
        sql`SELECT services.check_open_ticket_v2(
                     ${tenantId}::uuid, ${self}, ${input.kind}, ${input.topic},
                     ${input.priority}, ${input.sensitive ?? false},
                     ${input.aboutMyFranchise ?? false},
                     ${input.appealOfTicketId ?? null}::uuid)`,
      ),
    ),
  );
}

/** The definer stores and routes the ticket; returns its id and whether it waits. */
async function storeTicket(
  tx: ContextTransaction,
  tenantId: string,
  self: boolean,
  input: OpenTicketInput,
  envelope: Envelope,
): Promise<{ ticketId: string; waiting: boolean }> {
  const result = await tx.execute<{
    ticket_id_out: string;
    sensitive_out: boolean;
    routed_out: boolean;
  }>(
    sql`SELECT ticket_id_out::text AS ticket_id_out, sensitive_out, routed_out
          FROM services.open_ticket_v2(
                 ${tenantId}::uuid, ${self}, ${input.kind}, ${input.topic},
                 ${input.priority}, ${input.sensitive ?? false},
                 ${input.aboutMyFranchise ?? false},
                 ${input.appealOfTicketId ?? null}::uuid, ${envelope.dekId}::uuid,
                 ${envelope.body}::bytea, ${correlation()}::uuid)`,
  );
  const row = result.rows[0]!;
  return { ticketId: row.ticket_id_out, waiting: row.sensitive_out && !row.routed_out };
}

async function openTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  caller: HelpdeskCaller,
  idempotency: IdempotencyRequest,
  tenantId: string,
  self: boolean,
  input: OpenTicketInput,
): Promise<HelpdeskOutcomeOf<MyTicketDetail>> {
  const context = tenantContext(caller, tenantId);
  // A replay makes no data key (the franchise pattern, task 19 review API4),
  // nor does a refused request: the caller, the input and the per-person
  // limit are checked first, in a transaction of their own (task 45 pattern).
  const replay = await keyUsed(db, context, tenantId, caller.personId, idempotency.key);
  let envelope: Envelope | null = null;
  if (!replay) {
    await checkOpenTicket(db, context, tenantId, self, input);
    // TODO(M1-14): wrap the ticket key with the KMS key of the counselling
    // and safeguarding data class (D15), not the person data class.
    const dekId = await keyStore.createDataKey();
    envelope = { dekId, body: await encryptText(keyStore, dekId, input.description) };
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        // The key was not stored when we looked, but is now: the client retries.
        if (envelope === null) throw new ConflictException({ code: 'services.retry' });
        const stored = await storeTicket(tx, tenantId, self, input, envelope);
        return {
          result: { statusCode: 201, resourceType: 'services.ticket', resourceId: stored.ticketId },
          value: stored,
        };
      },
      { keySchema: 'services' },
    ),
  );
  const ticketId = outcome.replayed ? outcome.result.resourceId : outcome.value.ticketId;
  if (ticketId === null) throw new ConflictException({ code: 'services.retry' });
  if (!outcome.replayed && outcome.value.waiting) caseWaits(alert, ticketId);
  return { outcome, body: await readMyTicket(db, keyStore, caller.personId, ticketId) };
}

/**
 * Franchise staff open a ticket on a tenant where they hold
 * `services.ticket.create`; the database checks the code again on their
 * verified membership, and decides where the ticket goes.
 */
export async function openStaffTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  write: HelpdeskWrite,
  tenantId: string,
  input: OpenTicketInput,
): Promise<HelpdeskOutcomeOf<MyTicketDetail>> {
  return openTicket(db, keyStore, alert, write.caller, write.idempotency, tenantId, false, input);
}

/**
 * A signed-in student or applicant opens a ticket: a student's goes to their
 * current franchise (Milestone 2 task 2), an applicant's to the handling
 * franchise of their latest live application, or to HQ without one (read by
 * the database, never a client value); a retry keeps the tenant of its first
 * try.
 */
export async function openApplicantTicket(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  write: SelfHelpdeskWrite,
  input: OpenTicketInput,
): Promise<HelpdeskOutcomeOf<MyTicketDetail>> {
  const tenantId = await mapped(() =>
    withTransactionContext(
      db,
      { tenantIds: [], personId: write.personId, scopeAll: false },
      async (tx) => {
        const result = await tx.execute<{ key_tenant: string | null; tenant: string | null }>(
          sql`SELECT services.my_ticket_key_tenant(${write.idempotency.key})::text AS key_tenant,
                     services.my_ticket_tenant_v2()::text AS tenant`,
        );
        const row = result.rows[0];
        return row?.key_tenant ?? row?.tenant ?? null;
      },
    ),
  );
  if (tenantId === null) throw new NotFoundException();
  return openTicket(
    db,
    keyStore,
    alert,
    { personId: write.personId, tenantIds: [tenantId] },
    write.idempotency,
    tenantId,
    true,
    input,
  );
}
