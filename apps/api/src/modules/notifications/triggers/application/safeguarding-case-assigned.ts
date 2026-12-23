import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type OutboxEnvelope,
} from '../../../../platform/index.js';
import { readSafeguardingOfficerAddress } from '../../../identity/index.js';
import { readSafeguardingCaseAlert } from '../../../services/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
  SendTimeContext,
  SendTimeData,
} from '../../deliveries/domain/notification-trigger.js';

// The safeguarding case alert (Milestone 1 task 45, go-live gate (b); SRS
// OPS-09; decision log 2026-12-20: "the alert email says only 'new case,
// sign in' with the case ID, no names or content"). The services definers
// write one alert row and one `services.safeguarding_case.assigned` event
// per case and recipient when a case is routed to the designated officer
// (or the alternate) or a lead assigns it; this trigger turns each event
// into one email and one in-app notice. The delivery key names the alert,
// so a redelivered event never sends a second message.
//
// The message names the case id only, never the reporter, the subject, the
// tenant or what happened. It goes only while the recipient still has the
// case and still handles cases; the address comes at send time through
// core's officer-only definer and is never stored.

/** The alert's source: the alert row on the HQ tenant. */
export interface SafeguardingCaseAlertSource extends NotificationSource {
  readonly subjectType: 'services.case_alert';
}

/** `services.safeguarding_case.assigned` -> template `services.safeguarding_case_assigned`. */
export const SAFEGUARDING_CASE_ASSIGNED_TRIGGER: NotificationTrigger<SafeguardingCaseAlertSource> =
  {
    jobName: 'notifications.safeguarding-case-assigned',
    eventTypes: ['services.safeguarding_case.assigned'],
    sourceId: (event: OutboxEnvelope) => event.aggregateId,
    templateCode: 'services.safeguarding_case_assigned',
    decryptsRecipientAddress: true,
    inApp: true,
    async load(
      tx: ContextTransaction,
      alertId: string,
    ): Promise<SafeguardingCaseAlertSource | null> {
      const alert = await readSafeguardingCaseAlert(tx, alertId);
      if (alert === undefined) return null;
      return {
        tenantId: HQ_TENANT_ID,
        subjectType: 'services.case_alert',
        subjectId: alert.alertId,
        recipient: { kind: 'subject', personId: alert.recipientPersonId },
        // An officer who lost the case or the role since is not told.
        active: alert.recipientCurrent,
        variables: { caseId: alert.caseId },
      };
    },
    async prepareSend(
      context: SendTimeContext,
      source: SafeguardingCaseAlertSource,
    ): Promise<SendTimeData> {
      const decrypt = context.decrypt;
      const personId = source.recipient.personId;
      if (decrypt === undefined || personId === undefined) return {};
      const address = await withTransactionContext(
        context.db,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) => readSafeguardingOfficerAddress(tx, decrypt.keyStore, decrypt.principal, personId),
      );
      return address === undefined ? {} : { address };
    },
  };
