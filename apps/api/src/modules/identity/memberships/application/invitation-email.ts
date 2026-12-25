import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  storedCiphertext,
  type ContextTransaction,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
  type RowKeySweep,
} from '../../../../platform/index.js';

// What the notification module's invitation email reads and writes in
// identity (Milestone 2 task 3; SRS OPS-05, CMS-AWARD-05; migration
// 20270121000000; threat model IDN-12). The invitee's address is kept
// encrypted under the invitation's own data key until the email is sent;
// the one-time token is made at send time, only its SHA-256 is stored, and
// the token itself goes only into the email: never into a log, a URL, a
// stored body or a response. Once an invitation ends, the daily sweep
// clears the address and destroys its key.

/** Token layout: `<tenant id>.<32 random bytes, base64url>` (43 characters). */
const TOKEN_RANDOM_BYTES = 32;

/** An invitation's sending facts in the job's tenant. */
export interface InvitationEmailFacts {
  readonly tenantId: string;
  /** Pending, not expired, and with an address. */
  readonly live: boolean;
  readonly emailEnc: Buffer | null;
  readonly dekId: string | null;
}

/** The invitation's sending facts in `tx` (the job's tenant), or undefined outside it. */
export async function readInvitationEmailFacts(
  tx: ContextTransaction,
  invitationId: string,
): Promise<InvitationEmailFacts | undefined> {
  const result = await tx.execute<{
    tenant_id_out: string;
    live_out: boolean;
    email_enc_out: Buffer | null;
    email_dek_id_out: string | null;
  }>(
    sql`SELECT tenant_id_out::text, live_out, email_enc_out, email_dek_id_out::text
          FROM core.invitation_email_facts(${invitationId}::uuid)`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    tenantId: row.tenant_id_out,
    live: row.live_out,
    emailEnc: row.email_enc_out,
    dekId: row.email_dek_id_out,
  };
}

/** The invitee's address, decrypted at send time (metered); undefined without one. */
export async function decryptInvitationAddress(
  keyStore: PersonalDataKeyStore,
  principal: DecryptPrincipal,
  facts: InvitationEmailFacts,
): Promise<string | undefined> {
  if (facts.emailEnc === null || facts.dekId === null) return undefined;
  const plain = await keyStore.decrypt(principal, storedCiphertext(facts.dekId, facts.emailEnc));
  return plain.toString('utf8');
}

/** A fresh one-time token and the SHA-256 the database keeps. */
export function newInvitationToken(tenantId: string): { token: string; sha256: Buffer } {
  const token = `${tenantId.toLowerCase()}.${randomBytes(TOKEN_RANDOM_BYTES).toString('base64url')}`;
  return { token, sha256: createHash('sha256').update(token, 'utf8').digest() };
}

/**
 * Makes the invitation's one-time token for the email being sent and keeps
 * only its hash (replacing any earlier one, so only the last email's code
 * works). `attempt` is the delivery attempt: a lower one than the last
 * stored never replaces it. Undefined when the invitation is no longer live
 * or a later attempt already issued one: no email then.
 */
export async function issueInvitationToken(
  tx: ContextTransaction,
  facts: InvitationEmailFacts,
  invitationId: string,
  attempt: number,
): Promise<string | undefined> {
  const { token, sha256 } = newInvitationToken(facts.tenantId);
  const result = await tx.execute<{ issued: boolean }>(
    sql`SELECT core.issue_invitation_token(${invitationId}::uuid, ${sha256},
                                           ${attempt}::int) AS issued`,
  );
  return result.rows[0]?.issued === true ? token : undefined;
}

/**
 * The daily sweep of ended invitations' addresses, as app_worker
 * (runRowKeySweep(), task 67c): each ended invitation that still holds an
 * address is cleared and its key destroyed in one transaction, so the
 * address lives at most about a day longer than the invitation.
 */
export const INVITATION_EMAIL_KEY_SWEEP: RowKeySweep = {
  source: 'identity',
  failureCode: 'invitation-key-destruction-failed',
  list: 'SELECT tenant_id, invitation_id FROM core.invitation_emails_to_clear($1::uuid, $2::uuid, $3::int)',
  destroy: 'SELECT core.clear_invitation_email($1::uuid, $2::uuid)::text AS dek_id',
  keyWidth: 2,
};
