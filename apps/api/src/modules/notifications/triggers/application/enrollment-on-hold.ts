import type { ContextTransaction, OutboxEnvelope } from '../../../../platform/index.js';
import {
  ENROLLMENT_ALERT_AUDIENCES,
  readEnrollmentAlert,
  type EnrollmentAlertAudience,
} from '../../../sis/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// An accepted applicant could not be enrolled yet (Milestone 1 task 28;
// owner decision 2026-12-24): the handling franchise's counsellors and HQ's
// admissions officers each get one in-app notice (and, as every task 59
// notification, its email). The worker publishes each sis.enrollment_alerts
// row as `sis.enrollment_alert.<audience>` on its tenant; the job re-reads
// the alert through the sis definer in that tenant, and the delivery key
// names the alert, so an alert published twice sends once. The message
// names the application number only, never why the enrollment is held.
// It goes only while the recipient still holds the code that made them one.

/** The alert's source: the alert row, on its tenant. */
export interface EnrollmentAlertSource extends NotificationSource {
  readonly subjectType: 'sis.enrollment_alert';
}

function triggerFor(audience: EnrollmentAlertAudience): NotificationTrigger<EnrollmentAlertSource> {
  return {
    jobName: `notifications.sis-enrollment-on-hold-${audience}`,
    eventTypes: [`sis.enrollment_alert.${audience}`],
    sourceId: (event: OutboxEnvelope) => event.aggregateId,
    templateCode: `sis.enrollment_on_hold_${audience}`,
    inApp: true,
    async load(tx: ContextTransaction, alertId: string): Promise<EnrollmentAlertSource | null> {
      const alert = await readEnrollmentAlert(tx, alertId);
      if (alert?.audience !== audience) return null;
      return {
        tenantId: alert.tenantId,
        subjectType: 'sis.enrollment_alert',
        subjectId: alert.alertId,
        recipient: { kind: 'person', personId: alert.recipientPersonId },
        active: alert.recipientCurrent,
        variables: { applicationNumber: alert.applicationNumber },
      };
    },
  };
}

/** One trigger per audience (task 28). */
export const ENROLLMENT_ON_HOLD_TRIGGERS: readonly NotificationTrigger<EnrollmentAlertSource>[] =
  ENROLLMENT_ALERT_AUDIENCES.map(triggerFor);
