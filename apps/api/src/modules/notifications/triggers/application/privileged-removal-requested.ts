import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type OutboxEnvelope,
} from '../../../../platform/index.js';
import {
  readPrivilegedRemovalAlert,
  readPrivilegedRemovalAlertAddress,
} from '../../../identity/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
  SendTimeContext,
  SendTimeData,
} from '../../deliveries/domain/notification-trigger.js';

// Every request to remove an HQ privileged holder alerts every security
// auditor (Milestone 1 task 4; decision log 2026-12-19, task 12 review
// R3-4). core.request_privileged_removal() writes one alert row and one
// `core.privileged_removal.alert` event per current security_auditor holder
// in the request's transaction; this trigger turns each event into one email.
// The delivery key names the alert, so a redelivered event or a retry never
// sends a second message: one email per auditor per request.
//
// The address comes at send time through the alert's own definer read
// (bootstrap holders have no staff link, so the link-scoped person read would
// miss them), only while the recipient still holds security_auditor, and is
// never stored. The message names the request id only: never the person
// removed or who asked.

/** The alert's source: the alert row on the HQ tenant. */
export interface PrivilegedRemovalAlertSource extends NotificationSource {
  readonly subjectType: 'core.privileged_removal_alert';
}

/** `core.privileged_removal.alert` -> template `identity.privileged_removal_requested`. */
export const PRIVILEGED_REMOVAL_REQUESTED_TRIGGER: NotificationTrigger<PrivilegedRemovalAlertSource> =
  {
    jobName: 'notifications.privileged-removal-requested',
    eventTypes: ['core.privileged_removal.alert'],
    sourceId: (event: OutboxEnvelope) => event.aggregateId,
    templateCode: 'identity.privileged_removal_requested',
    decryptsRecipientAddress: true,
    // Also in the auditor's in-app list (Milestone 1 task 59): IDs only.
    inApp: true,
    async load(
      tx: ContextTransaction,
      alertId: string,
    ): Promise<PrivilegedRemovalAlertSource | null> {
      const alert = await readPrivilegedRemovalAlert(tx, alertId);
      if (alert === undefined) return null;
      return {
        tenantId: HQ_TENANT_ID,
        subjectType: 'core.privileged_removal_alert',
        subjectId: alert.alertId,
        // The address is given at send time (prepareSend), never stored;
        // the person is named for the in-app notice and the delivery row.
        recipient: { kind: 'subject', personId: alert.recipientPersonId },
        // An auditor who lost the role since is not told.
        active: alert.recipientCurrent,
        // More than 1: the same person was named again within 7 days (S1 f).
        variables: {
          requestId: alert.requestId,
          recentRequests: String(alert.recentRequests),
          // A suspected takeover of an approver: a second approver must
          // confirm the suspension (review round 2).
          namesApprover: alert.namesApprover ? 'yes' : 'no',
        },
      };
    },
    async prepareSend(
      context: SendTimeContext,
      source: PrivilegedRemovalAlertSource,
    ): Promise<SendTimeData> {
      const decrypt = context.decrypt;
      if (decrypt === undefined) return {};
      const address = await withTransactionContext(
        context.db,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) =>
          readPrivilegedRemovalAlertAddress(
            tx,
            decrypt.keyStore,
            decrypt.principal,
            source.subjectId,
          ),
      );
      return address === undefined ? {} : { address };
    },
  };
