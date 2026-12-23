import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  CaseHandedOver,
  MyTicketDetail,
  MyTicketPage,
  MyTicketSummary,
  StaffTicketDetail,
  StaffTicketMessage,
  StaffTicketPage,
  StaffTicketSummary,
  TicketHistoryEntry,
  TicketKind,
  TicketMessageCreated,
  TicketOutcome,
  TicketPriority,
  TicketReferred,
  TicketStatus,
  TicketTopic,
} from '@ivu/contracts';
import { sql, type SQL } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type DecryptPrincipal,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { mappedHelpdesk as mapped } from './helpdesk-errors.js';

// The helpdesk (Milestone 1 task 55; SRS CMS-SVC-02, NFR-06, OPS-09,
// REG-06; database design D9, D14, D15; migration 20261226200200; decision
// log 2026-12-26).
//
// Every read and write is one call to a definer of fn_services_helpdesk,
// which checks the caller's permission and need to know again and writes
// the audit event in the same transaction. This file only builds the
// envelopes and decrypts them: every text is encrypted under the ticket's
// own data key before it reaches the database, and decrypted only for the
// requester and the people who work the ticket. The services module keeps
// its own idempotency keys (D9).

/** The caller as the policy guard established it. */
export interface HelpdeskCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A state-changing request: the caller and the interceptor's idempotency request. */
export interface HelpdeskWrite {
  readonly caller: HelpdeskCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A self-scope state-changing request (the requester's own routes). */
export interface SelfHelpdeskWrite {
  readonly personId: string;
  readonly idempotency: IdempotencyRequest;
}

/** A step taken or replayed, with its answer. */
export interface HelpdeskOutcomeOf<B> {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly body: B;
}

/** A page request of the ticket lists. */
export interface TicketPageRequest {
  readonly limit: number;
  readonly beforeId?: string;
}

/** What a new ticket holds once validated by its contract. */
export interface OpenTicketInput {
  readonly kind: TicketKind;
  readonly topic: TicketTopic;
  readonly priority: TicketPriority;
  readonly description: string;
  readonly sensitive?: boolean;
  readonly aboutMyFranchise?: boolean;
  readonly appealOfTicketId?: string;
}

/**
 * Who works a ticket: an agent of the path's tenant queue, or a specialist
 * (the HQ routes on their own sensitive cases).
 */
export type StaffSeat =
  { readonly role: 'agent'; readonly tenantId: string } | { readonly role: 'specialist' };

/** The answer of a staff write that keeps the caller on the ticket. */
export type StaffStepResult = HelpdeskOutcomeOf<StaffTicketDetail>;

function correlation(): string | null {
  return getCorrelationId() ?? null;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function principalOf(personId: string): DecryptPrincipal {
  return { kind: 'person', id: personId };
}

/** The transaction context on one tenant of the caller's scope (404 otherwise). */
function tenantContext(caller: HelpdeskCaller, tenantId: string): TransactionContext {
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The requester's own routes run in self scope with their keys on the HQ
 * tenant (the applications pattern, task 24); the definers match the
 * ticket by the signed-in person, never by the scope.
 */
function selfContext(personId: string): TransactionContext {
  return { tenantIds: [HQ_TENANT_ID], personId, scopeAll: false };
}

function seatContext(caller: HelpdeskCaller, seat: StaffSeat): TransactionContext {
  return tenantContext(caller, seat.role === 'agent' ? seat.tenantId : HQ_TENANT_ID);
}

function seatTenant(seat: StaffSeat): string | null {
  return seat.role === 'agent' ? seat.tenantId : null;
}

/** The ticket columns every read selects, from a row expression such as `t.` or `(r.ticket).`. */
function ticketColumns(row: string): SQL {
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

interface TicketRow extends Record<string, unknown> {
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

function mySummary(row: TicketRow): MyTicketSummary {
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

function staffSummary(row: TicketRow): StaffTicketSummary {
  return {
    ...mySummary(row),
    handlingTenantId: row.handling_tenant_id,
    aboutTenantId: row.about_tenant_id,
    assignedToPersonId: row.assigned_to,
  };
}

function pageOf<T>(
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

async function decryptText(
  keyStore: PersonalDataKeyStore,
  personId: string,
  dekId: string,
  bytes: Buffer,
): Promise<string> {
  return (await keyStore.decrypt(principalOf(personId), storedCiphertext(dekId, bytes))).toString(
    'utf8',
  );
}

async function encryptText(
  keyStore: PersonalDataKeyStore,
  dekId: string,
  text: string,
): Promise<Buffer> {
  return Buffer.from((await keyStore.encrypt(personKeyId(dekId), Buffer.from(text, 'utf8'))).bytes);
}

/** True when the caller already used this key on this tenant: the request is a replay. */
async function keyUsed(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
  key: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ used: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM services.idempotency_keys k
                          WHERE k.tenant_id = ${tenantId}::uuid
                            AND k.principal_id = ${personId}::uuid
                            AND k.key = ${key}) AS used`,
    );
    return result.rows[0]?.used === true;
  });
}

/**
 * A sensitive case nobody could take must not wait silently (CMS-SVC-02):
 * operations hear of it at once, with the ticket id only; the worker routes
 * it as soon as a specialist can take it.
 */
function caseWaits(alert: AlertSink, ticketId: string): void {
  alert({
    source: 'services',
    code: 'sensitive-case-unassigned',
    subject: ticketId,
    message: 'a sensitive helpdesk case has no support specialist; it waits for routing',
  });
}

// ---------------------------------------------------------------------------
// The requester
// ---------------------------------------------------------------------------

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
  let envelope: { readonly dekId: string; readonly body: Buffer } | null = null;
  if (!replay) {
    await mapped(() =>
      withTransactionContext(db, context, (tx) =>
        tx.execute(
          sql`SELECT services.check_open_ticket(
                       ${tenantId}::uuid, ${self}, ${input.kind}, ${input.topic},
                       ${input.priority}, ${input.sensitive ?? false},
                       ${input.aboutMyFranchise ?? false},
                       ${input.appealOfTicketId ?? null}::uuid)`,
        ),
      ),
    );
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
        const result = await tx.execute<{
          ticket_id_out: string;
          sensitive_out: boolean;
          routed_out: boolean;
        }>(
          sql`SELECT ticket_id_out::text AS ticket_id_out, sensitive_out, routed_out
                FROM services.open_ticket(
                       ${tenantId}::uuid, ${self}, ${input.kind}, ${input.topic},
                       ${input.priority}, ${input.sensitive ?? false},
                       ${input.aboutMyFranchise ?? false},
                       ${input.appealOfTicketId ?? null}::uuid, ${envelope.dekId}::uuid,
                       ${envelope.body}::bytea, ${correlation()}::uuid)`,
        );
        const row = result.rows[0]!;
        return {
          result: {
            statusCode: 201,
            resourceType: 'services.ticket',
            resourceId: row.ticket_id_out,
          },
          value: {
            ticketId: row.ticket_id_out,
            waiting: row.sensitive_out && !row.routed_out,
          },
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
 * A signed-in applicant opens a ticket: it goes to the handling franchise of
 * their latest live application, or to HQ without one (read by the
 * database, never a client value); a retry keeps the tenant of its first try.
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
                     services.my_ticket_tenant()::text AS tenant`,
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

/** The data key of a ticket the caller may write on (404 otherwise). */
async function ticketKey(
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
async function messageWrite(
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

// ---------------------------------------------------------------------------
// Agents and specialists
// ---------------------------------------------------------------------------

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
  const messages: StaffTicketMessage[] = [];
  const history: TicketHistoryEntry[] = [];
  for (const row of rows) {
    if (row.row_kind_out === 'message' && row.body_enc_out !== null && row.person_id_out !== null) {
      messages.push({
        id: row.row_id_out,
        authorPersonId: row.person_id_out,
        authorRole: row.code_out as StaffTicketMessage['authorRole'],
        text: await decryptText(keyStore, caller.personId, first.dek_id, row.body_enc_out),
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
