import type { ContextTransaction, OutboxEnvelope } from '../../../../platform/index.js';
import { TRANSFER_NOTICE_EVENT, readTransferNotice } from '../../../sis/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// A student's transfer between franchises is complete (Milestone 1 task 30;
// OPS-06 "the student is notified"): the student gets one in-app notice
// (and, as every task 59 notification, its email). The worker publishes
// each sis.transfer_notices row as `sis.transfer_notice.completed` on the
// receiving franchise; the job re-reads the notice through the sis definer
// in that tenant, and the delivery key names the notice, so a notice
// published twice sends once. The message names no franchise, course or
// grade: it tells the student that their records and access stay and where
// to sign in. It goes only while the transfer is still the latest one.

/** The notice's source: the notice row, on its tenant. */
export interface TransferNoticeSource extends NotificationSource {
  readonly subjectType: 'sis.transfer_notice';
}

/** The completed-transfer trigger (task 30). */
export const TRANSFER_COMPLETED_TRIGGER: NotificationTrigger<TransferNoticeSource> = {
  jobName: 'notifications.sis-transfer-completed',
  eventTypes: [TRANSFER_NOTICE_EVENT],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'sis.transfer_completed',
  inApp: true,
  async load(tx: ContextTransaction, noticeId: string): Promise<TransferNoticeSource | null> {
    const notice = await readTransferNotice(tx, noticeId);
    if (notice === undefined) return null;
    return {
      tenantId: notice.tenantId,
      subjectType: 'sis.transfer_notice',
      subjectId: notice.noticeId,
      recipient: { kind: 'person', personId: notice.studentId },
      active: notice.current,
      variables: {},
    };
  },
};
