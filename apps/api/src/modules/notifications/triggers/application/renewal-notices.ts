import {
  RENEWAL_NOTICE_KINDS,
  type ContextTransaction,
  type OutboxEnvelope,
  type RenewalNoticeKind,
} from '../../../../platform/index.js';
import { readRenewalNotice } from '../../../franchise/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// The franchise renewal messages (Milestone 1 task 50, go-live gate (e);
// SRS FMS-10 "notify owners before expiry"): one trigger per kind. The
// worker publishes each franchise.renewal_notices row as
// `franchise.renewal_notice.<kind>` on the tenant it goes out on (the
// franchise for its owners, HQ for HQ staff; the recipient's staff link
// there lets the job read their address); the job re-reads the notice
// through the franchise definer in that tenant, and the delivery key names
// the notice, so a notice published twice sends one email and one in-app
// notice. The messages name the agreement version or the remediation item
// and a day count only: never the franchise's remediation text, its people
// or its money (TOP-8).

/** The source of a renewal notice: the notice row, on its tenant. */
export interface RenewalNoticeSource extends NotificationSource {
  readonly subjectType: 'franchise.renewal_notice';
}

function variablesOf(
  kind: RenewalNoticeKind,
  subjectRef: string,
  daysLeft: number | null,
): Record<string, string> {
  if (kind === 'remediation_overdue') return { itemId: subjectRef };
  if (kind === 'agreement_lapsed') return { versionId: subjectRef };
  return { versionId: subjectRef, daysLeft: String(daysLeft ?? 0) };
}

function triggerFor(kind: RenewalNoticeKind): NotificationTrigger<RenewalNoticeSource> {
  return {
    jobName: `notifications.franchise-${kind.replaceAll('_', '-')}`,
    eventTypes: [`franchise.renewal_notice.${kind}`],
    sourceId: (event: OutboxEnvelope) => event.aggregateId,
    templateCode: `franchise.${kind}`,
    inApp: true,
    async load(tx: ContextTransaction, noticeId: string): Promise<RenewalNoticeSource | null> {
      const notice = await readRenewalNotice(tx, noticeId);
      // A notice of another kind never matches this trigger's template.
      if (notice?.kind !== kind) return null;
      return {
        tenantId: notice.tenantId,
        subjectType: 'franchise.renewal_notice',
        subjectId: notice.noticeId,
        recipient: { kind: 'person', personId: notice.personId },
        // Each reminder or escalation is told once it happened.
        active: true,
        variables: variablesOf(kind, notice.subjectRef, notice.daysLeft),
      };
    },
  };
}

/** One trigger per renewal notice kind (task 50). */
export const RENEWAL_NOTICE_TRIGGERS: readonly NotificationTrigger<RenewalNoticeSource>[] =
  RENEWAL_NOTICE_KINDS.map(triggerFor);
