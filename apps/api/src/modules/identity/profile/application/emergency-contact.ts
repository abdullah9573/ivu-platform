import {
  EmergencyContactSchema,
  type OwnEmergencyContact,
  type SetEmergencyContactRequest,
} from '@ivu/contracts';
import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  KeyStoreError,
  executeIdempotent,
  getCorrelationId,
  personKeyId,
  storedCiphertext,
  withTransactionContext,
  writeAuditEvent,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';

// The person's own emergency contact (Milestone 1 task 28; SRS CMS-SIS-01
// "emergency contact with scoped access"; D14). It is a field of the
// person's own record (core.person_pii.emergency_contact_enc), encrypted
// under their data key; only the person reads it here and only the person
// writes it, through core.set_own_emergency_contact() (owner
// fn_core_self_profile), with the row version they read (D8). The email is
// never written here (IDN-12). The contact is a third party's personal
// data: it never reaches a log or an audit record (the audit event names
// the change only).

/** The `core.<code>:` prefix of a refusal raised by the definer, if any. */
function refusalPrefix(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const prefix = /^(core\.[a-z_]+):/.exec(current.message)?.[1];
    if (prefix !== undefined) return prefix;
    current = current.cause;
  }
  return undefined;
}

/** The self-scope transaction of a person: their own row only. */
function selfScope(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

interface OwnRow extends Record<string, unknown> {
  dek_id: string;
  emergency_contact_enc: Buffer | null;
  row_version: number;
}

async function ownRow(db: Database, personId: string): Promise<OwnRow> {
  const row = await withTransactionContext(db, selfScope(personId), async (tx) => {
    const result = await tx.execute<OwnRow>(
      sql`SELECT p.dek_id::text, p.emergency_contact_enc, p.row_version
            FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
    );
    return result.rows[0];
  });
  if (row === undefined) throw new NotFoundException();
  return row;
}

/**
 * The signed-in person's own emergency contact and the row version to send
 * with a change. A value whose key was erased reads as none; a key-store
 * outage answers 503.
 */
export async function readOwnEmergencyContact(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
): Promise<OwnEmergencyContact> {
  const row = await ownRow(db, personId);
  if (row.emergency_contact_enc === null) {
    return { emergencyContact: null, rowVersion: row.row_version };
  }
  let plain: Buffer;
  try {
    plain = await keyStore.decrypt(
      { kind: 'person', id: personId },
      storedCiphertext(row.dek_id, row.emergency_contact_enc),
    );
  } catch (error) {
    // An erased person's key is gone: the value reads as none. Any other
    // key-store failure is an outage, never shown as "no contact", so the
    // person does not overwrite a contact they still have.
    if (error instanceof KeyStoreError && error.message === 'keystore.key_unknown') {
      return { emergencyContact: null, rowVersion: row.row_version };
    }
    throw new ServiceUnavailableException();
  }
  // Never JSON.parse's message: it can quote the third party's data.
  let value: unknown;
  try {
    value = JSON.parse(plain.toString('utf8'));
  } catch {
    value = null;
  }
  const parsed = EmergencyContactSchema.safeParse(value);
  return {
    emergencyContact: parsed.success ? parsed.data : null,
    rowVersion: row.row_version,
  };
}

/** The contact sealed under the person's own key, or null to clear it. */
async function sealContact(
  keyStore: PersonalDataKeyStore,
  dekId: string,
  contact: SetEmergencyContactRequest['emergencyContact'],
): Promise<Buffer | null> {
  if (contact === null) return null;
  const sealed = await keyStore.encrypt(
    personKeyId(dekId),
    Buffer.from(JSON.stringify(contact), 'utf8'),
  );
  return Buffer.from(sealed.bytes);
}

/** The account-change audit event of a set or cleared contact (no contact data in it). */
async function auditContactChange(
  tx: Parameters<typeof writeAuditEvent>[0],
  personId: string,
  cleared: boolean,
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: 'account_change',
    action: 'core.emergency_contact.updated',
    outcome: 'success',
    severity: 'info',
    reasonCode: cleared ? 'cleared' : 'set',
    actor: { type: 'person', id: personId },
    target: { type: 'core.person', id: personId },
    subjectPersonId: personId,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/** What a change needs from the request, all from the server side. */
export interface OwnProfileWrite {
  readonly personId: string;
  readonly idempotency: IdempotencyRequest;
}

/**
 * Sets or clears the signed-in person's own emergency contact, encrypted
 * under their own key before it reaches the database. A stale row version
 * answers 409 `identity.row_version_conflict`. Idempotent (SRS §19): the
 * key lives on the HQ tenant (self scope), like every self route's.
 */
export async function setOwnEmergencyContact(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: OwnProfileWrite,
  body: SetEmergencyContactRequest,
): Promise<{
  readonly outcome: IdempotentOutcome<OwnEmergencyContact>;
  readonly value: OwnEmergencyContact;
}> {
  const { dek_id: dekId } = await ownRow(db, write.personId);
  const envelope = await sealContact(keyStore, dekId, body.emergencyContact);
  let outcome: IdempotentOutcome<OwnEmergencyContact>;
  try {
    outcome = await executeIdempotent(
      db,
      selfScope(write.personId),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: write.personId },
      async (tx) => {
        const result = await tx.execute<{ row_version: number }>(
          sql`SELECT core.set_own_emergency_contact(${envelope}::bytea,
                                                    ${body.rowVersion}::integer) AS row_version`,
        );
        await auditContactChange(tx, write.personId, body.emergencyContact === null);
        return {
          result: { statusCode: 200, resourceType: null, resourceId: null },
          value: {
            emergencyContact: body.emergencyContact,
            rowVersion: Number(result.rows[0]!.row_version),
          },
        };
      },
    );
  } catch (error) {
    const prefix = refusalPrefix(error);
    if (prefix === 'core.row_version_conflict') {
      throw new ConflictException({ code: 'identity.row_version_conflict' });
    }
    if (prefix === 'core.person_not_found') throw new NotFoundException();
    throw error;
  }
  if (!outcome.replayed) return { outcome, value: outcome.value };
  return { outcome, value: await readOwnEmergencyContact(db, keyStore, write.personId) };
}
