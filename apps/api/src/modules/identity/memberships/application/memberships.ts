import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  normalizeEmail,
  personKeyId,
  writeOutboxEvent,
  type ContextTransaction,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';

// Staff invitations and memberships (database design D3 "Protected write
// paths", D4; data model 2.19.3; threat model IDN-12, PG-6, TOP-3; V-N1;
// Milestone 0 task 12). A staff membership exists only with the person's
// consent: they accept an invitation in their own session, or an
// administrator creates a brand-new person (persons.ts). Nothing here
// writes core.memberships directly; app roles have no INSERT on it.

/** Token layout: `<tenant id>.<32 random bytes, base64url>` (43 characters). */
const TOKEN_RANDOM_BYTES = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An invitation that cannot be used. One code for every reason (invalid,
 * expired, used, or held by another person; review N1), so the caller learns
 * nothing about the invitation.
 */
export class InvitationError extends Error {
  override readonly name = 'InvitationError';
}

/**
 * A new invitation. Its one-time token is never answered: the invitation
 * email makes it at send time and sends it only to the invitee (Milestone 2
 * task 3, IDN-12).
 */
export interface CreatedInvitation {
  readonly invitationId: string;
}

/** An invitation for a tenant in the caller's scope. */
export interface InviteMemberInput {
  readonly tenantId: string;
  readonly kind: 'staff' | 'contractor' | 'owner';
  readonly title?: string;
  readonly email: string;
}

/**
 * Creates an invitation (core.invite_member_v2) with the invitee's address
 * encrypted under the invitation's own data key, and the event that emails
 * it (`core.invitation.created`, in the same transaction, D13). The token
 * stored now is a random one nobody ever sees: the email job replaces it
 * with the one it sends (Milestone 2 task 3).
 */
export async function inviteMember(
  tx: ContextTransaction,
  keyStore: PersonalDataKeyStore,
  input: InviteMemberInput,
): Promise<CreatedInvitation> {
  // The database matches the token's tenant prefix in its canonical
  // lower-case form (review N8).
  const tenantId = input.tenantId.toLowerCase();
  if (!UUID.test(tenantId)) throw new InvitationError('identity.tenant_id_invalid');
  const email = normalizeEmail(input.email);
  const emailIndex = await keyStore.blindIndex('email', email);
  const dekId = await keyStore.createDataKey();
  const emailEnc = Buffer.from(
    (await keyStore.encrypt(personKeyId(dekId), Buffer.from(email, 'utf8'))).bytes,
  );
  const unusedToken = createHash('sha256').update(randomBytes(TOKEN_RANDOM_BYTES)).digest();
  const result = await tx.execute<{ id: string; inviter: string }>(
    sql`SELECT core.invite_member_v2(${tenantId}::uuid, ${input.kind}, ${input.title ?? null},
                                     ${emailIndex.hmac}, ${emailIndex.keyVersion},
                                     ${unusedToken}, ${emailEnc}, ${dekId}::uuid)::text AS id,
               app.person_id()::text AS inviter`,
  );
  // The definer refused a caller who is not signed in, so the inviter is set.
  const { id: invitationId, inviter } = result.rows[0]!;
  await writeOutboxEvent(tx, {
    tenantId,
    actor: { type: 'person', id: inviter },
    eventType: 'core.invitation.created',
    aggregateType: 'core.invitation',
    aggregateId: invitationId,
    payload: { invitation_id: invitationId },
  });
  return { invitationId };
}

/**
 * Accepts an invitation in the invitee's own session (core.accept_invitation):
 * the transaction context must hold the signed-in person. Returns undefined
 * when the token belongs to another person: the database has written a
 * `denied` audit event, so the caller COMMITS the transaction and only then
 * answers exactly as for an invalid invitation (InvitationError, review N1).
 * The route (POST /v1/invitations/accept, invitation-acceptance.ts) takes the
 * token only in the POST body and answers with `Referrer-Policy: no-referrer`
 * and `Cache-Control: no-store` (IDN-12).
 * @returns the new membership id, or undefined (see above).
 */
export async function acceptInvitation(
  tx: ContextTransaction,
  token: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ id: string | null }>(
    sql`SELECT core.accept_invitation(${token})::text AS id`,
  );
  return result.rows[0]?.id ?? undefined;
}

/** Revokes a pending invitation (core.revoke_invitation, review N5). */
export async function revokeInvitation(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly invitationId: string },
): Promise<void> {
  await tx.execute(
    sql`SELECT core.revoke_invitation(${input.tenantId}::uuid, ${input.invitationId}::uuid)`,
  );
}

/**
 * Ends a membership now, closes its person link and revokes the person's
 * pending invitations in that tenant (core.end_membership).
 */
export async function endMembership(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly membershipId: string; readonly reasonCode: string },
): Promise<void> {
  await tx.execute(
    sql`SELECT core.end_membership(${input.tenantId}::uuid, ${input.membershipId}::uuid,
                                   ${input.reasonCode})`,
  );
}
