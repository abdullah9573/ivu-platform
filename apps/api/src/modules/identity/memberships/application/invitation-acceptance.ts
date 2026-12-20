import type { AcceptedInvitation } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { acceptInvitation, InvitationError } from './memberships.js';

// POST /v1/invitations/accept, the work (Milestone 1 task 2; data model
// 2.19.3; threat model IDN-12, TOP-3; decision log 2026-12-19: verified email
// with the same key version, inviter re-checked at acceptance, wrong-person
// acceptance audited; review N1).
//
// core.accept_invitation() decides everything in the database, in the
// invitee's own session: the token's hash, its tenant prefix, pending and
// unexpired, the inviter still allowed to invite, and the signed-in
// person's VERIFIED email blind index (same key version). The API only
// passes the token through and answers.
//
// Idempotency (SRS §19, D13): the work runs inside executeIdempotent() with
// the key on the HQ tenant (a self-scope request), so a retry with the same
// key returns the same membership instead of "invalid" (the invitation is
// no longer pending after the first acceptance).
//
// A token held by another person: the function writes a `denied`
// `core.invitation.refused` audit event and returns NULL. That event must
// survive, but executeIdempotent() rolls back any failed work and must never
// store a refusal as a result. So the refusal leaves the idempotent
// transaction (rolled back, nothing stored) and the call runs once more in
// a plain transaction that commits only when it again returns NULL: the
// audit event is kept, nothing else changes. The caller then gets exactly
// the answer of an invalid token (InvitationError).

/** The signed-in person and their request, all from the server side. */
export interface AcceptInvitationInput {
  /** The verified person (sign-in guard), never from the body. */
  readonly personId: string;
  /** The one-time token, from the POST body only (IDN-12). */
  readonly token: string;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
}

/** The accepted (or replayed) membership. */
export interface InvitationAcceptance {
  readonly outcome: IdempotentOutcome<string>;
  readonly accepted: AcceptedInvitation;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** core.accept_invitation() refuses an invalid token with insufficient_privilege. */
const INVALID_INVITATION = '42501';

/** Signals the wrong-person result out of the idempotent transaction. */
class HeldByAnotherPersonSignal extends Error {
  override readonly name = 'HeldByAnotherPersonSignal';
}

/** Signals that the audit-only retry would have accepted: roll it back. */
class UnexpectedAcceptanceSignal extends Error {
  override readonly name = 'UnexpectedAcceptanceSignal';
}

function databaseCode(error: unknown): string | undefined {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = value?.code ?? value?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Accepts the invitation for the signed-in person, idempotently. Throws
 * InvitationError('identity.invitation_invalid') for an invalid, expired,
 * used or revoked token and for a token held by another person, alike.
 */
export async function acceptInvitationForSelf(
  db: Database,
  input: AcceptInvitationInput,
): Promise<InvitationAcceptance> {
  const context: TransactionContext = { tenantIds: [], personId: input.personId, scopeAll: false };
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      // A self-scope request: the key belongs to the person on the HQ tenant (D13).
      { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.personId },
      async (tx) => {
        const membershipId = await acceptInvitation(tx, input.token);
        if (membershipId === undefined) throw new HeldByAnotherPersonSignal();
        return {
          result: { statusCode: 201, resourceType: 'core.membership', resourceId: membershipId },
          value: membershipId,
        };
      },
    );
  } catch (error) {
    if (error instanceof HeldByAnotherPersonSignal) {
      await recordRefusal(db, context, input.token);
      throw new InvitationError('identity.invitation_invalid');
    }
    // The database refused the token: the message, which may name values,
    // never reaches the client (API-5).
    if (databaseCode(error) === INVALID_INVITATION) {
      throw new InvitationError('identity.invitation_invalid');
    }
    throw error;
  }
  const membershipId = outcome.result.resourceId;
  if (membershipId === null || !UUID.test(membershipId)) {
    throw new Error('identity.acceptance_result_invalid');
  }
  // A replay rebuilds the body from the stored id (no body is stored, D13):
  // a person always sees their own memberships (RLS self policy).
  const tenantId = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ tenant_id: string }>(
      sql`SELECT m.tenant_id::text FROM core.memberships m
           WHERE m.id = ${membershipId}::uuid AND m.person_id = ${input.personId}::uuid`,
    );
    return result.rows[0]?.tenant_id;
  });
  if (tenantId === undefined) throw new Error('identity.accepted_membership_missing');
  return { outcome, accepted: { membershipId, tenantId } };
}

/**
 * Keeps the `core.invitation.refused` audit event of a wrong-person attempt
 * (see above). Commits only when the function again returns NULL; any other
 * result is rolled back, and the caller answers "invalid" either way.
 */
async function recordRefusal(
  db: Database,
  context: TransactionContext,
  token: string,
): Promise<void> {
  try {
    await withTransactionContext(db, context, async (tx) => {
      if ((await acceptInvitation(tx, token)) !== undefined) {
        throw new UnexpectedAcceptanceSignal();
      }
    });
  } catch (error) {
    // The invitation changed in between (accepted, revoked, expired): the
    // answer stays "invalid" and nothing else is kept.
    if (error instanceof UnexpectedAcceptanceSignal) return;
    if (databaseCode(error) === INVALID_INVITATION) return;
    throw error;
  }
}
