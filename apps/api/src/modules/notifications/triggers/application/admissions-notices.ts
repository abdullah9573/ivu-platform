import {
  APPLICANT_NOTICE_KINDS,
  type ApplicantNoticeKind,
  type ContextTransaction,
  type OutboxEnvelope,
} from '../../../../platform/index.js';
import { readApplicantNotice } from '../../../admissions/index.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from '../../deliveries/domain/notification-trigger.js';

// The applicant's admissions messages (Milestone 1 task 27; SRS CMS-ADM-04
// "Exercise each transition and confirm notifications"): one trigger per
// kind of offer, decision and appeal transition. The worker publishes each
// admissions.applicant_notices row as `admissions.applicant_notice.<kind>`
// on the handling tenant (the applicant's person link there lets the job
// read their address); the job re-reads the notice through the admissions
// definer in that tenant, and the delivery key names the notice, so a notice
// published twice sends one email and one in-app notice. The messages name
// the application only; the reasons stay behind the applicant's sign-in.

/** The source of an applicant notice: the notice row, on its tenant. */
export interface ApplicantNoticeSource extends NotificationSource {
  readonly subjectType: 'admissions.applicant_notice';
}

function triggerFor(kind: ApplicantNoticeKind): NotificationTrigger<ApplicantNoticeSource> {
  return {
    jobName: `notifications.admissions-${kind.replaceAll('_', '-')}`,
    eventTypes: [`admissions.applicant_notice.${kind}`],
    sourceId: (event: OutboxEnvelope) => event.aggregateId,
    templateCode: `admissions.${kind}`,
    inApp: true,
    async load(tx: ContextTransaction, noticeId: string): Promise<ApplicantNoticeSource | null> {
      const notice = await readApplicantNotice(tx, noticeId);
      // A notice of another kind never matches this trigger's template.
      if (notice?.kind !== kind) return null;
      return {
        tenantId: notice.tenantId,
        subjectType: 'admissions.applicant_notice',
        subjectId: notice.noticeId,
        recipient: { kind: 'person', personId: notice.personId },
        // Each transition is told once it happened, whatever came after.
        active: true,
        // The email names the application number; the in-app notice
        // names nothing (its subject is the notice).
        variables: { applicationNumber: notice.applicationNumber },
      };
    },
  };
}

/** One trigger per applicant notice kind (task 27). */
export const ADMISSIONS_NOTICE_TRIGGERS: readonly NotificationTrigger<ApplicantNoticeSource>[] =
  APPLICANT_NOTICE_KINDS.map(triggerFor);
