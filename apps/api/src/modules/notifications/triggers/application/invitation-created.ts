import {
  withTransactionContext,
  type ContextTransaction,
  type OutboxEnvelope,
} from '../../../../platform/index.js';
import {
  decryptInvitationAddress,
  issueInvitationToken,
  readInvitationEmailFacts,
} from '../../../identity/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
  SendTimeContext,
  SendTimeData,
} from '../../deliveries/domain/notification-trigger.js';

// A staff invitation is emailed to the invitee, exactly once (Milestone 2
// task 3, carry-over of the Milestone 1 task 7 follow-up; SRS OPS-05,
// CMS-AWARD-05; decision log 2026-12-20, review DN3). The identity module
// writes one `core.invitation.created` event in the invitation's
// transaction; the delivery key names the invitation, so a redelivered
// event or a retry never sends a second email.
//
// The invitee is not a person yet: the recipient is the invitation itself,
// and its address is decrypted at send time from the invitation's own data
// key, never stored. The one-time token is made in prepareSend(), after the
// delivery is claimed, and exists only in the email: the database keeps
// only its SHA-256, and the token is never in a log, a URL (the email holds
// a code to type in), the delivery row or any response. An invitation that
// is no longer pending (accepted, revoked or expired) gets no email.

/** The invitation's source: the invitation row in its tenant. */
export interface InvitationSource extends NotificationSource {
  readonly subjectType: 'core.invitation';
}

/** `core.invitation.created` -> template `identity.invitation`. */
export const INVITATION_CREATED_TRIGGER: NotificationTrigger<InvitationSource> = {
  jobName: 'notifications.invitation-created',
  eventTypes: ['core.invitation.created'],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'identity.invitation',
  decryptsRecipientAddress: true,
  async load(tx: ContextTransaction, invitationId: string): Promise<InvitationSource | null> {
    const facts = await readInvitationEmailFacts(tx, invitationId);
    if (facts === undefined) return null;
    return {
      tenantId: facts.tenantId,
      subjectType: 'core.invitation',
      subjectId: invitationId,
      // The address comes at send time (prepareSend), never stored.
      recipient: { kind: 'subject' },
      active: facts.live,
      variables: {},
    };
  },
  async prepareSend(context: SendTimeContext, source: InvitationSource): Promise<SendTimeData> {
    const decrypt = context.decrypt;
    if (decrypt === undefined) return {};
    const scope = { tenantIds: [source.tenantId], personId: null, scopeAll: false };
    return withTransactionContext(context.db, scope, async (tx) => {
      const facts = await readInvitationEmailFacts(tx, source.subjectId);
      if (facts?.live !== true) return {};
      const address = await decryptInvitationAddress(decrypt.keyStore, decrypt.principal, facts);
      if (address === undefined) return {};
      // Made last, after every check and a lease check, so a token exists
      // only for an email about to go out; the write is fenced by the
      // attempt number, so an attempt that lost its lease never replaces
      // the token a later attempt sent (review finding 1).
      await context.assertLeaseHeld();
      const token = await issueInvitationToken(tx, facts, source.subjectId, context.attempt);
      if (token === undefined) return {};
      return { address, variables: { invitationCode: token } };
    });
  },
};
