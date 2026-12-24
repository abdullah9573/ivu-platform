import { NotFoundException } from '@nestjs/common';
import type { StaffTicketDetail, TicketKind, TicketPriority, TicketTopic } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  personKeyId,
  storedCiphertext,
  type AlertSink,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';

// The helpdesk (Milestone 1 task 55; SRS CMS-SVC-02, NFR-06, OPS-09,
// REG-06; database design D9, D14, D15; migration 20261226200200; decision
// log 2026-12-26).
//
// Every read and write is one call to a definer of fn_services_helpdesk,
// which checks the caller's permission and need to know again and writes
// the audit event in the same transaction. These files only build the
// envelopes and decrypt them: every text is encrypted under the ticket's
// own data key before it reaches the database, and decrypted only for the
// requester and the people who work the ticket. The services module keeps
// its own idempotency keys (D9).
//
// This file holds the callers, their contexts and the envelope helpers;
// the requester and staff paths each have their own file.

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

/** The transaction context on one tenant of the caller's scope (404 otherwise). */
export function tenantContext(caller: HelpdeskCaller, tenantId: string): TransactionContext {
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/**
 * The requester's own routes run in self scope with their keys on the HQ
 * tenant (the applications pattern, task 24); the definers match the
 * ticket by the signed-in person, never by the scope.
 */
export function selfContext(personId: string): TransactionContext {
  return { tenantIds: [HQ_TENANT_ID], personId, scopeAll: false };
}

/** The context of a staff seat: the agent's queue tenant or HQ for a specialist. */
export function seatContext(caller: HelpdeskCaller, seat: StaffSeat): TransactionContext {
  return tenantContext(caller, seat.role === 'agent' ? seat.tenantId : HQ_TENANT_ID);
}

/** The queue tenant a definer takes for the seat: the agent's, or null for a specialist. */
export function seatTenant(seat: StaffSeat): string | null {
  return seat.role === 'agent' ? seat.tenantId : null;
}

/**
 * A ticket text decrypted for `personId` (decryption is metered per person);
 * null once the ticket's key was destroyed under its retention rule (task
 * 67c, D14): the key store then no longer knows the key. Every other key
 * store error still fails (503), so a fault never looks like an erasure.
 */
export async function decryptText(
  keyStore: PersonalDataKeyStore,
  personId: string,
  dekId: string,
  bytes: Buffer,
): Promise<string | null> {
  try {
    return (
      await keyStore.decrypt({ kind: 'person', id: personId }, storedCiphertext(dekId, bytes))
    ).toString('utf8');
  } catch (error) {
    if (error instanceof KeyStoreError && error.message === 'keystore.key_unknown') return null;
    throw error;
  }
}

/** A ticket text sealed under the ticket's data key. */
export async function encryptText(
  keyStore: PersonalDataKeyStore,
  dekId: string,
  text: string,
): Promise<Buffer> {
  return Buffer.from((await keyStore.encrypt(personKeyId(dekId), Buffer.from(text, 'utf8'))).bytes);
}

/**
 * A sensitive case nobody could take must not wait silently (CMS-SVC-02):
 * operations hear of it at once, with the ticket id only; the worker routes
 * it as soon as a specialist can take it.
 */
export function caseWaits(alert: AlertSink, ticketId: string): void {
  alert({
    source: 'services',
    code: 'sensitive-case-unassigned',
    subject: ticketId,
    message: 'a sensitive helpdesk case has no support specialist; it waits for routing',
  });
}
