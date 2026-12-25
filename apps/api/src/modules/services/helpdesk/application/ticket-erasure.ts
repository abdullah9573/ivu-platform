import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';

// A person's own helpdesk ticket keys under the privacy module's approved
// erasure (Milestone 1 task 67c follow-ups; SRS SEC-08; database design D9,
// D14; migration 20270121000200). Each helpdesk ticket has its own data key,
// which the person's key does not cover; these steps destroy them, one per
// services-only transaction (D9). Every definer asks privacy again whether
// the request allows it. Safeguarding cases are never touched.

/** An approved erasure: the subject and the request. */
export interface TicketErasure {
  readonly personId: string;
  readonly requestId: string;
}

/** Rounds of listing before the erasure gives up for this run. */
const ERASURE_ROUNDS = 5;

interface TicketKey {
  readonly tenantId: string;
  readonly ticketId: string;
}

async function pendingTicketKeys(
  db: Database,
  context: TransactionContext,
  erasure: TicketErasure,
): Promise<TicketKey[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ tenant_id: string; ticket_id: string }>(
      sql`SELECT k.tenant_id::text AS tenant_id, k.ticket_id::text AS ticket_id
            FROM services.erasure_ticket_keys(${erasure.personId}::uuid,
                                              ${erasure.requestId}::uuid) k`,
    );
    return result.rows.map((row) => ({ tenantId: row.tenant_id, ticketId: row.ticket_id }));
  });
}

async function destroyTicketKey(
  db: Database,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  context: TransactionContext,
  erasure: TicketErasure,
  key: TicketKey,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ dek_id: string | null }>(
      sql`SELECT services.destroy_ticket_key_for_erasure(
                 ${key.tenantId}::uuid, ${key.ticketId}::uuid, ${erasure.personId}::uuid,
                 ${erasure.requestId}::uuid)::text AS dek_id`,
    );
    const dekId = result.rows[0]?.dek_id ?? null;
    if (dekId === null) return false;
    await keyStore.destroyDataKey(dekId);
    return true;
  });
}

/**
 * Destroys the key of every own helpdesk ticket of an erased person, one per
 * transaction (the definer records it and returns the key; the key is
 * destroyed before the commit). It lists again until nothing is left. A
 * ticket that is still open or named by an open appeal (`privacy.ticket_open`)
 * or under a legal hold (`privacy.legal_hold_active`) stops the run, so the
 * erasure's key step stays pending. Safe to repeat; returns how many it
 * destroyed.
 */
export async function destroyTicketKeysForErasure(
  db: Database,
  keyStore: Pick<PersonalDataKeyStore, 'destroyDataKey'>,
  context: TransactionContext,
  erasure: TicketErasure,
): Promise<number> {
  let destroyed = 0;
  for (let round = 0; round < ERASURE_ROUNDS; round += 1) {
    const keys = await pendingTicketKeys(db, context, erasure);
    if (keys.length === 0) return destroyed;
    for (const key of keys) {
      if (await destroyTicketKey(db, keyStore, context, erasure, key)) destroyed += 1;
    }
  }
  if ((await pendingTicketKeys(db, context, erasure)).length === 0) return destroyed;
  throw new ConflictException({ code: 'privacy.erasure_incomplete' });
}
