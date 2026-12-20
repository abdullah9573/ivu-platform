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
