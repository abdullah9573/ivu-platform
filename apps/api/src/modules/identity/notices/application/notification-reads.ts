import { sql } from 'drizzle-orm';
import {
  storedCiphertext,
  type ContextTransaction,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// What the notifications module reads from identity (Milestone 1 task 7;
// database design D9, D14, D17; threat model VK-2, TOP-8). Both reads run
// in the worker's own transaction, scoped to the job's tenant only, under
// row-level security (migration 20261220004200): a grant or a person outside
// that tenant is simply not there. Nothing here writes, and the email
// address is decrypted only when a message is sent, never stored.

/** A role grant as the role-granted notice needs it. */
export interface RoleGrantNotice {
  readonly tenantId: string;
  readonly grantId: string;
  readonly personId: string;
  readonly roleCode: string;
  /** The role's display name from the role catalog (not personal data). */
  readonly roleName: string;
  /** True while the grant is approved, not revoked and not expired. */
  readonly current: boolean;
}

/** Reads a grant for its notice; undefined when not visible in this tenant. */
export async function readRoleGrantNotice(
  tx: ContextTransaction,
  grantId: string,
): Promise<RoleGrantNotice | undefined> {
  const result = await tx.execute<{
    tenant_id: string;
    id: string;
    person_id: string;
    code: string;
    name: string;
    current: boolean;
  }>(
    sql`SELECT g.tenant_id::text, g.id::text, m.person_id::text, r.code, r.name,
               (g.status = 'approved' AND g.revoked_at IS NULL
                AND (g.valid_to IS NULL OR g.valid_to > now())) AS current
          FROM core.role_grants g
          JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
          JOIN core.roles r ON r.id = g.role_id
         WHERE g.id = ${grantId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        tenantId: row.tenant_id,
        grantId: row.id,
        personId: row.person_id,
        roleCode: row.code,
        roleName: row.name,
        current: row.current,
      };
}

/**
 * The email address of a person linked to the transaction's tenant,
 * decrypted through the key store (metered per principal); undefined when
 * the person is not visible there or has no email.
 */
export async function readPersonEmail(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  personId: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ dek_id: string; email_enc: Buffer | null }>(
    sql`SELECT p.dek_id::text, p.email_enc FROM core.person_pii p
         WHERE p.person_id = ${personId}::uuid`,
  );
  const row = result.rows[0];
  if (row?.email_enc === null || row?.email_enc === undefined) return undefined;
  const plain = await keyStore.decrypt(principal, storedCiphertext(row.dek_id, row.email_enc));
  return plain.toString('utf8');
}

/** A security auditor's alert about a requested removal of an HQ privileged holder. */
export interface PrivilegedRemovalAlertNotice {
  readonly alertId: string;
  readonly requestId: string;
  readonly recipientPersonId: string;
  /** True while the recipient still holds security_auditor on HQ. */
  readonly recipientCurrent: boolean;
  /** Removal requests naming the same person in the 7 days up to this one, this one included. */
  readonly recentRequests: number;
  /** A suspected takeover of an approver (privacy officer or security auditor). */
  readonly namesApprover: boolean;
}

/**
 * Reads a removal alert (Milestone 1 task 4) through its definer function;
 * undefined for an unknown alert. Alerts are HQ-operational (kind G) and
 * their events are on the HQ tenant.
 */
export async function readPrivilegedRemovalAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<PrivilegedRemovalAlertNotice | undefined> {
  const result = await tx.execute<{
    request_id_out: string;
    recipient_person_id_out: string;
    recipient_current_out: boolean;
    recent_requests_out: number;
    names_approver_out: boolean;
  }>(
    sql`SELECT request_id_out::text, recipient_person_id_out::text, recipient_current_out,
               recent_requests_out, names_approver_out
          FROM core.privileged_removal_alert(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        alertId,
        requestId: row.request_id_out,
        recipientPersonId: row.recipient_person_id_out,
        recipientCurrent: row.recipient_current_out,
        recentRequests: row.recent_requests_out,
        namesApprover: row.names_approver_out,
      };
}

/**
 * The email address of a removal alert's recipient, decrypted through the
 * key store (metered per principal), only while they still hold
 * security_auditor on HQ; undefined otherwise. HQ holders set up by the
 * bootstrap runbook have no staff link, so the link-scoped readPersonEmail()
 * would not find them; the definer function reads the one recipient of the
 * one alert (Milestone 1 task 4).
 */
export async function readPrivilegedRemovalAlertAddress(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  alertId: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ dek_id_out: string; email_enc_out: Buffer | null }>(
    sql`SELECT dek_id_out::text, email_enc_out
          FROM core.privileged_removal_alert_address(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  if (row?.email_enc_out === null || row?.email_enc_out === undefined) return undefined;
  const plain = await keyStore.decrypt(
    principal,
    storedCiphertext(row.dek_id_out, row.email_enc_out),
  );
  return plain.toString('utf8');
}

/** A security auditor's alert about an ended break-glass grant or a bulk export (Milestone 1 task 57). */
export interface HqAccessAlertNotice {
  readonly alertId: string;
  readonly kind: 'break_glass_review' | 'bulk_export';
  /** The review to record, for a break-glass alert. */
  readonly reviewId: string | null;
  /** The export, and its people and tenants, for a bulk-export alert. */
  readonly exportId: string | null;
  readonly subjectCount: number | null;
  readonly tenantCount: number | null;
  readonly recipientPersonId: string;
  /** True while the recipient still holds security_auditor on HQ. */
  readonly recipientCurrent: boolean;
}

/**
 * Reads an HQ access alert (Milestone 1 task 57) through its definer
 * function; undefined for an unknown alert. Alerts are HQ-operational
 * (kind G) and their events are on the HQ tenant.
 */
export async function readHqAccessAlert(
  tx: ContextTransaction,
  alertId: string,
): Promise<HqAccessAlertNotice | undefined> {
  const result = await tx.execute<{
    kind_out: HqAccessAlertNotice['kind'];
    review_id_out: string | null;
    export_id_out: string | null;
    recipient_person_id_out: string;
    recipient_current_out: boolean;
    subject_count_out: string | null;
    tenant_count_out: string | null;
  }>(
    sql`SELECT kind_out, review_id_out::text, export_id_out::text,
               recipient_person_id_out::text, recipient_current_out,
               subject_count_out::text, tenant_count_out::text
          FROM core.hq_access_alert(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        alertId,
        kind: row.kind_out,
        reviewId: row.review_id_out,
        exportId: row.export_id_out,
        // Capped far below 2^53 by the table's CHECKs.
        subjectCount: row.subject_count_out === null ? null : Number(row.subject_count_out),
        tenantCount: row.tenant_count_out === null ? null : Number(row.tenant_count_out),
        recipientPersonId: row.recipient_person_id_out,
        recipientCurrent: row.recipient_current_out,
      };
}

/**
 * The email address of an HQ access alert's recipient, decrypted through
 * the key store, only while they still hold security_auditor on HQ;
 * undefined otherwise (as readPrivilegedRemovalAlertAddress(); Milestone 1
 * task 57).
 */
export async function readHqAccessAlertAddress(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  alertId: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ dek_id_out: string; email_enc_out: Buffer | null }>(
    sql`SELECT dek_id_out::text, email_enc_out
          FROM core.hq_access_alert_address(${alertId}::uuid)`,
  );
  const row = result.rows[0];
  if (row?.email_enc_out === null || row?.email_enc_out === undefined) return undefined;
  const plain = await keyStore.decrypt(
    principal,
    storedCiphertext(row.dek_id_out, row.email_enc_out),
  );
  return plain.toString('utf8');
}

/**
 * The email address of a current HQ safeguarding officer (Milestone 1 task
 * 45), decrypted through the key store; undefined for anyone else. The case
 * alert's recipient is checked again by the services alert read; this read
 * itself answers only for a person who still handles cases.
 */
export async function readSafeguardingOfficerAddress(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  personId: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ dek_id_out: string; email_enc_out: Buffer | null }>(
    sql`SELECT dek_id_out::text, email_enc_out
          FROM core.safeguarding_officer_address(${personId}::uuid)`,
  );
  const row = result.rows[0];
  if (row?.email_enc_out === null || row?.email_enc_out === undefined) return undefined;
  const plain = await keyStore.decrypt(
    principal,
    storedCiphertext(row.dek_id_out, row.email_enc_out),
  );
  return plain.toString('utf8');
}
