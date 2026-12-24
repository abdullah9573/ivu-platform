import type { ContextTransaction, OutboxEnvelope } from '../../../../platform/index.js';
import { ENROLLMENT_WINDOW_ALERT_EVENT, readEnrollmentWindowAlert } from '../../../sis/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// A held accepted applicant's intake closes soon (Milestone 1 task 28c;
// owner decision 2026-12-24 on duplicates): each HQ admissions officer gets
// one in-app notice (and, as every task 59 notification, its email). The
// job re-reads the alert through the sis definer on HQ, and the delivery
// key names the alert, so an alert published twice sends once. The message
// names the application number and the days left, never why it is held,
// and goes only while the recipient still holds the code and the applicant
// is still not enrolled.

/** The alert's source: the alert row, on HQ. */
export interface EnrollmentWindowAlertSource extends NotificationSource {
  readonly subjectType: 'sis.enrollment_window_alert';
}

/** The intake-closing trigger (task 28c). */
export const ENROLLMENT_WINDOW_CLOSING_TRIGGER: NotificationTrigger<EnrollmentWindowAlertSource> = {
  jobName: 'notifications.sis-enrollment-window-closing-hq',
  eventTypes: [ENROLLMENT_WINDOW_ALERT_EVENT],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'sis.enrollment_window_closing_hq',
  inApp: true,
  async load(tx: ContextTransaction, alertId: string): Promise<EnrollmentWindowAlertSource | null> {
    const alert = await readEnrollmentWindowAlert(tx, alertId);
    if (alert === undefined) return null;
    return {
      tenantId: alert.tenantId,
      subjectType: 'sis.enrollment_window_alert',
      subjectId: alert.alertId,
      recipient: { kind: 'person', personId: alert.recipientPersonId },
      active: alert.recipientCurrent,
      variables: {
        applicationNumber: alert.applicationNumber,
        daysLeft: String(alert.daysLeft),
      },
    };
  },
};
