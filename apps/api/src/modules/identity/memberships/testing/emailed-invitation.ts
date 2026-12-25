import { withTransactionContext, type ContextDatabase } from '../../../../platform/index.js';
import type { CreatedInvitation } from '../application/memberships.js';
import { issueInvitationToken, readInvitationEmailFacts } from '../application/invitation-email.js';

// Test-only (Milestone 2 task 3): since the invitation's one-time token is
// made only by the email job and goes only into the email, tests that accept
// an invitation get it the way the job does: through the worker's own
// definers, in the invitation's tenant, after the invitation is committed.

/** An invitation as a test sees it once the invitee has the email. */
export interface EmailedInvitation extends CreatedInvitation {
  readonly token: string;
}

/**
 * Waits for an invitation made in `created` and returns it with the token
 * the invitation email would carry (made by core.issue_invitation_token() as
 * app_worker in `tenantId`).
 */
export async function emailed(
  worker: ContextDatabase,
  tenantId: string,
  created: Promise<CreatedInvitation>,
): Promise<EmailedInvitation> {
  const invitation = await created;
  const tenant = tenantId.toLowerCase();
  const token = await withTransactionContext(
    worker,
    { tenantIds: [tenant], personId: null, scopeAll: false },
    async (tx) => {
      const facts = await readInvitationEmailFacts(tx, invitation.invitationId);
      if (facts === undefined) throw new Error('the invitation is not visible to the worker');
      return issueInvitationToken(tx, facts, invitation.invitationId, 1);
    },
  );
  if (token === undefined) throw new Error('the invitation is no longer live');
  return { ...invitation, token };
}
