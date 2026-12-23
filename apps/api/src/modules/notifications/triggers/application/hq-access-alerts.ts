import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type OutboxEnvelope,
} from '../../../../platform/index.js';
import { readHqAccessAlert, readHqAccessAlertAddress } from '../../../identity/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
  SendTimeContext,
  SendTimeData,
} from '../../deliveries/domain/notification-trigger.js';

// The HQ access alerts to every security auditor (Milestone 1 task 57; SRS
// TEN-05 "Emergency access expires and generates independent review
// alert"; threat model Q-6 "a bulk export ... raises an alert"). The core
// functions of migration 20261223170000 write one alert row and one event
// per current security_auditor holder: `core.break_glass.review_due` when a
// break-glass grant ended (never to the grantee, the requester or an
// approver), `core.data_export.bulk_requested` when a bulk export is asked
// for (never to the requester). Each trigger turns its event into one email
// and one in-app notice; the delivery key names the alert, so a redelivered
// event never sends a second message.
//
// The address comes at send time through the alert's own definer read, only
// while the recipient still holds security_auditor, and is never stored.
// The messages name IDs and counts only: never the grantee, the requester
// or the data.

/** The alert's source: the alert row on the HQ tenant. */
export interface HqAccessAlertSource extends NotificationSource {
  readonly subjectType: 'core.hq_access_alert';
}

async function loadAlert(
  tx: ContextTransaction,
  alertId: string,
  kind: 'break_glass_review' | 'bulk_export',
): Promise<HqAccessAlertSource | null> {
  const alert = await readHqAccessAlert(tx, alertId);
  // An alert of the other kind never matches this trigger's template.
  if (alert?.kind !== kind) return null;
  const variables: Record<string, string> =
    kind === 'break_glass_review'
      ? { reviewId: alert.reviewId ?? '' }
      : {
          exportId: alert.exportId ?? '',
          subjectCount: String(alert.subjectCount ?? 0),
          tenantCount: String(alert.tenantCount ?? 0),
        };
  return {
    tenantId: HQ_TENANT_ID,
    subjectType: 'core.hq_access_alert',
    subjectId: alert.alertId,
    recipient: { kind: 'subject', personId: alert.recipientPersonId },
    // An auditor who lost the role since is not told.
    active: alert.recipientCurrent,
    variables,
  };
}

async function prepareAddress(
  context: SendTimeContext,
  source: HqAccessAlertSource,
): Promise<SendTimeData> {
  const decrypt = context.decrypt;
  if (decrypt === undefined) return {};
  const address = await withTransactionContext(
    context.db,
    { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
    (tx) => readHqAccessAlertAddress(tx, decrypt.keyStore, decrypt.principal, source.subjectId),
  );
  return address === undefined ? {} : { address };
}

/** `core.break_glass.review_due` -> template `identity.break_glass_review_due`. */
export const BREAK_GLASS_REVIEW_DUE_TRIGGER: NotificationTrigger<HqAccessAlertSource> = {
  jobName: 'notifications.break-glass-review-due',
  eventTypes: ['core.break_glass.review_due'],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'identity.break_glass_review_due',
  decryptsRecipientAddress: true,
  inApp: true,
  load: (tx, alertId) => loadAlert(tx, alertId, 'break_glass_review'),
  prepareSend: prepareAddress,
};

/** `core.data_export.bulk_requested` -> template `identity.bulk_export_requested`. */
export const BULK_EXPORT_REQUESTED_TRIGGER: NotificationTrigger<HqAccessAlertSource> = {
  jobName: 'notifications.bulk-export-requested',
  eventTypes: ['core.data_export.bulk_requested'],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'identity.bulk_export_requested',
  decryptsRecipientAddress: true,
  inApp: true,
  load: (tx, alertId) => loadAlert(tx, alertId, 'bulk_export'),
  prepareSend: prepareAddress,
};
