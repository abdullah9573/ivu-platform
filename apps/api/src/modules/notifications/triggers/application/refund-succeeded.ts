import type { ContextTransaction, OutboxEnvelope } from '../../../../platform/index.js';
import { REFUND_NOTICE_EVENT, readRefundNotice } from '../../../finance/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// A refund succeeded (Milestone 2 task 6; CMS-FIN-03; decision log
// 2026-12-24, task 54 open question 2): the invoice's student gets one
// in-app notice (and, as every task 59 notification, its email). The worker
// publishes each finance.refund_notices row as
// `finance.refund_notice.succeeded` on the refund's book; the job re-reads
// the notice through the finance definer in that tenant, and the delivery
// key names the notice, so a notice published twice sends once. The message
// names no amount, payment method or reason (D12).

/** The notice's source: the notice row, on its tenant. */
export interface RefundNoticeSource extends NotificationSource {
  readonly subjectType: 'finance.refund_notice';
}

/** The refund-succeeded trigger (Milestone 2 task 6). */
export const REFUND_SUCCEEDED_TRIGGER: NotificationTrigger<RefundNoticeSource> = {
  jobName: 'notifications.finance-refund-succeeded',
  eventTypes: [REFUND_NOTICE_EVENT],
  sourceId: (event: OutboxEnvelope) => event.aggregateId,
  templateCode: 'finance.refund_succeeded',
  inApp: true,
  async load(tx: ContextTransaction, noticeId: string): Promise<RefundNoticeSource | null> {
    const notice = await readRefundNotice(tx, noticeId);
    if (notice === undefined) return null;
    return {
      tenantId: notice.tenantId,
      subjectType: 'finance.refund_notice',
      subjectId: notice.noticeId,
      recipient: { kind: 'person', personId: notice.personId },
      active: true,
      variables: {},
    };
  },
};
