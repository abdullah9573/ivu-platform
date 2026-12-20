import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// SQL of notifications.deliveries and delivery_keys (data model 2.15;
// database design D3, D10; CMS-AWARD-05; Milestone 1 task 7). Every call runs
// in a transaction scoped to one tenant (app_worker, row-level security);
// each statement touches the notifications schema only (D9). The status
// steps are checked again by the trigger notifications.check_delivery_change().

/** How long a send attempt holds its delivery before another may take over. */
export const SEND_LEASE_SECONDS = 120;

/** What a delivery is planned for. */
export interface PlannedDeliveryInput {
  readonly tenantId: string;
  /** IDs and codes only (delivery_keys CHECK). */
  readonly key: string;
  readonly templateCode: string;
  readonly locale: string;
  readonly subjectType: string;
  readonly subjectId: string;
  /** The recipient person, or null when the source gives the address at send time. */
  readonly personId: string | null;
}

/** A delivery row as the job reads it. */
export interface DeliveryRow {
  readonly id: string;
  readonly status: 'pending' | 'sending' | 'sent' | 'failed' | 'rejected' | 'skipped';
  readonly personId: string | null;
  readonly templateCode: string;
  readonly versionNo: number;
  readonly locale: string;
  readonly bodySha256: Buffer;
  readonly attempts: number;
  /** True while another attempt's send lease runs. */
  readonly leased: boolean;
}

/** Thrown when a delivery is not in the state the job needs. */
export class DeliveryStateError extends Error {
  override readonly name = 'DeliveryStateError';
}

/** Thrown when no active template version exists for a code and locale. */
export class TemplateNotFoundError extends Error {
  override readonly name = 'TemplateNotFoundError';
}

interface DeliveryRecord extends Record<string, unknown> {
  id: string;
  status: DeliveryRow['status'];
  person_id: string | null;
  code: string;
  version_no: number;
  locale: string;
  body_sha256: Buffer;
  attempts: number;
  leased: boolean;
}

function toRow(record: DeliveryRecord): DeliveryRow {
  return {
    id: record.id,
    status: record.status,
    personId: record.person_id,
    templateCode: record.code,
    versionNo: record.version_no,
    locale: record.locale,
    bodySha256: record.body_sha256,
    attempts: record.attempts,
    leased: record.leased,
  };
}

/** Reads one delivery of the transaction's tenant with its template version. */
export async function readDelivery(
  tx: ContextTransaction,
  tenantId: string,
  deliveryId: string,
): Promise<DeliveryRow | undefined> {
  const result = await tx.execute<DeliveryRecord>(
    sql`SELECT d.id::text, d.status, d.person_id::text, t.code, v.version_no, v.locale,
               v.body_sha256, d.attempts,
               (d.status = 'sending' AND d.lease_expires_at > now()) AS leased
          FROM notifications.deliveries d
          JOIN notifications.template_versions v ON v.id = d.template_version_id
          JOIN notifications.templates t ON t.id = v.template_id
         WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${deliveryId}::uuid`,
  );
  const record = result.rows[0];
  return record === undefined ? undefined : toRow(record);
}

/**
 * Plans a delivery exactly once per key (CMS-AWARD-05): the first call
 * claims the key and inserts the delivery, pending, or skipped when the
 * person switched the topic off for a template that is not mandatory; a
 * later call with the same key, even after a month boundary, returns the
 * existing delivery. Two calls racing on one key serialise on the key's
 * primary key: the second waits, then finds the first one's row.
 */
export async function planDelivery(
  tx: ContextTransaction,
  input: PlannedDeliveryInput,
): Promise<DeliveryRow> {
  const claimed = await tx.execute<{ delivery_id: string }>(
    sql`INSERT INTO notifications.delivery_keys (tenant_id, idempotency_key, delivery_id)
        VALUES (${input.tenantId}::uuid, ${input.key}, app.uuidv7())
        ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
        RETURNING delivery_id::text`,
  );
  let deliveryId = claimed.rows[0]?.delivery_id;
  if (deliveryId !== undefined) {
    const template = await tx.execute<{
      version_id: string;
      channel: string;
      topic: string;
      mandatory: boolean;
    }>(
      sql`SELECT v.id::text AS version_id, t.channel, t.topic, t.mandatory
            FROM notifications.templates t
            JOIN notifications.template_versions v ON v.template_id = t.id
           WHERE t.code = ${input.templateCode} AND v.locale = ${input.locale}
             AND v.status = 'active'`,
    );
    const version = template.rows[0];
    if (version === undefined) throw new TemplateNotFoundError('notifications.template_not_found');
    let optedOut = false;
    if (!version.mandatory && input.personId !== null) {
      const preference = await tx.execute<{ enabled: boolean }>(
        sql`SELECT p.enabled FROM notifications.preferences p
             WHERE p.person_id = ${input.personId}::uuid AND p.channel = ${version.channel}
               AND p.topic = ${version.topic}`,
      );
      optedOut = preference.rows[0]?.enabled === false;
    }
    await tx.execute(
      sql`INSERT INTO notifications.deliveries (tenant_id, id, template_version_id, channel,
                                                subject_type, subject_id, person_id, status,
                                                last_error_code)
          VALUES (${input.tenantId}::uuid, ${deliveryId}::uuid, ${version.version_id}::uuid,
                  ${version.channel}, ${input.subjectType}, ${input.subjectId}::uuid,
                  ${input.personId}::uuid, ${optedOut ? 'skipped' : 'pending'},
                  ${optedOut ? 'notifications.preference_off' : null})`,
    );
  } else {
    const existing = await tx.execute<{ delivery_id: string }>(
      sql`SELECT k.delivery_id::text FROM notifications.delivery_keys k
           WHERE k.tenant_id = ${input.tenantId}::uuid AND k.idempotency_key = ${input.key}`,
    );
    deliveryId = existing.rows[0]?.delivery_id;
  }
  const row =
    deliveryId === undefined ? undefined : await readDelivery(tx, input.tenantId, deliveryId);
  // A key always comes with its delivery (one transaction); if one is ever
  // missing, refuse rather than send without a record.
  if (row === undefined) throw new DeliveryStateError('notifications.delivery_missing');
  return row;
}

/**
 * Before a send, an attempt stops unless its lease still runs for at least
 * this long: longer than one provider call (10 s timeout, no SDK retry), so
 * a slow attempt never sends after another attempt could take over (review
 * S1/D2).
 */
export const SEND_LEASE_MARGIN_SECONDS = 30;

/**
 * Takes a delivery for one send attempt: pending or failed, or sending with
 * an expired lease (a worker that crashed mid-send). Counts the attempt,
 * records the provider and sets the lease. Returns the attempt number this
 * call claimed (the attempt's fence: later writes of this attempt require
 * it), or undefined when the delivery is not in a state to send (already
 * sent, rejected, skipped, or another attempt holds the lease).
 */
export async function claimDelivery(
  tx: ContextTransaction,
  tenantId: string,
  deliveryId: string,
  providerCode: string,
): Promise<number | undefined> {
  const result = await tx.execute<{ attempts: number }>(
    sql`UPDATE notifications.deliveries
           SET status = 'sending', attempts = attempts + 1, provider_code = ${providerCode},
               lease_expires_at = now() + make_interval(secs => ${SEND_LEASE_SECONDS}),
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${deliveryId}::uuid
           AND (status IN ('pending', 'failed')
                OR (status = 'sending' AND lease_expires_at < now()))
     RETURNING attempts`,
  );
  return result.rows[0]?.attempts;
}

/**
 * True while the claimed attempt still holds the delivery with at least
 * SEND_LEASE_MARGIN_SECONDS of its lease left; checked just before sending.
 */
export async function leaseStillHeld(
  tx: ContextTransaction,
  tenantId: string,
  deliveryId: string,
  attempt: number,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT d.id::text FROM notifications.deliveries d
         WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${deliveryId}::uuid
           AND d.status = 'sending' AND d.attempts = ${attempt}
           AND d.lease_expires_at > now() + make_interval(secs => ${SEND_LEASE_MARGIN_SECONDS})`,
  );
  return result.rows.length === 1;
}

/**
 * Records the provider's acceptance of the message for the claimed attempt.
 * Returns false when another attempt took the delivery over (lost lease).
 */
export async function markSent(
  tx: ContextTransaction,
  tenantId: string,
  deliveryId: string,
  attempt: number,
  providerRef: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE notifications.deliveries
           SET status = 'sent', provider_ref = ${providerRef}, sent_at = now(),
               lease_expires_at = NULL, last_error_code = NULL,
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${deliveryId}::uuid
           AND status = 'sending' AND attempts = ${attempt}
     RETURNING id::text`,
  );
  return result.rows.length === 1;
}

/**
 * Records a failed attempt: `failed` is tried again by the job, `rejected`
 * never. The code is a fixed error code, never provider text. Returns false
 * when another attempt took the delivery over (lost lease): nothing changes.
 */
export async function markFailed(
  tx: ContextTransaction,
  tenantId: string,
  deliveryId: string,
  attempt: number,
  outcome: 'failed' | 'rejected',
  errorCode: string,
): Promise<boolean> {
  const result = await tx.execute<{ id: string }>(
    sql`UPDATE notifications.deliveries
           SET status = ${outcome}, last_error_code = ${errorCode}, lease_expires_at = NULL,
               row_version = row_version + 1, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND id = ${deliveryId}::uuid
           AND status = 'sending' AND attempts = ${attempt}
     RETURNING id::text`,
  );
  return result.rows.length === 1;
}
