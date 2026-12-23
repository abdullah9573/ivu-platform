import { sql } from 'drizzle-orm';
import {
  APPLICANT_NOTICE_KINDS,
  HQ_TENANT_ID,
  withTransactionContext,
  writeOutboxEvent,
  type ApplicantNoticeKind,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The applicant's messages about offers, decisions and appeals (Milestone 1
// task 27; SRS CMS-ADM-04 "Exercise each transition and confirm
// notifications"; database design D9, D13; migration 20261224200200).
//
// Each transition queues one admissions.applicant_notices row in its own
// transaction. Only core has an outbox, and a transaction never touches two
// module schemas (D9), so the worker publishes each pending notice as a
// core outbox event on the notice's tenant in a core transaction, then
// marks it published in an admissions transaction. A crash between the two publishes it again; the
// notification trigger's delivery key (template, notice, recipient) sends
// it once (at least once in, exactly once out, OBX-4).

/** The worker's transactions: the HQ tenant (the record's owner) to list the notices. */
const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/**
 * A notice is published on its tenant (the handling tenant when it was
 * queued): the applicant's person link to it is what lets the email job
 * read their address (the applicant has no HQ link).
 */
function noticeContext(tenantId: string): TransactionContext {
  return { tenantIds: [tenantId], personId: null, scopeAll: false };
}

/** Notices published per page. */
export const NOTICE_PUBLISH_BATCH = 100;

/** At most this many pages per run, so one run stays short. */
const MAX_NOTICE_PAGES = 20;

function isKind(kind: string): kind is ApplicantNoticeKind {
  return (APPLICANT_NOTICE_KINDS as readonly string[]).includes(kind);
}

/**
 * Publishes the pending applicant notices, oldest first, each in its own
 * pair of transactions (core outbox, then the admissions mark). Returns how
 * many it published.
 */
export async function publishApplicantNotices(
  db: Database,
  batchSize = NOTICE_PUBLISH_BATCH,
): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_NOTICE_PAGES; page += 1) {
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ notice_id: string; tenant_id: string; kind: string }>(
        sql`SELECT p.notice_id::text, p.tenant_id::text, p.kind
              FROM admissions.pending_applicant_notices(${batchSize}::integer) p`,
      );
      return result.rows;
    });
    for (const notice of pending) {
      // The table's check holds the same list; an unknown kind is a bug.
      if (!isKind(notice.kind)) throw new Error('admissions.notice_kind_unknown');
      await withTransactionContext(db, noticeContext(notice.tenant_id), (tx) =>
        writeOutboxEvent(tx, {
          tenantId: notice.tenant_id,
          actor: { type: 'system' },
          eventType: `admissions.applicant_notice.${notice.kind}`,
          aggregateType: 'admissions.applicant_notice',
          aggregateId: notice.notice_id,
          payload: { notice_id: notice.notice_id },
        }),
      );
      await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
        tx.execute(
          sql`SELECT admissions.mark_applicant_notice_published(${notice.notice_id}::uuid)`,
        ),
      );
      total += 1;
    }
    if (pending.length < batchSize) break;
  }
  return total;
}

/** One applicant notice as its notification job re-reads it (IDs and codes only). */
export interface ApplicantNoticeFacts {
  readonly noticeId: string;
  /** The tenant the message goes out on (the handling tenant when queued). */
  readonly tenantId: string;
  readonly kind: ApplicantNoticeKind;
  readonly personId: string;
  readonly applicationId: string;
  readonly applicationNumber: string;
}

/**
 * Reads one notice in the notification job's transaction (scope: the
 * event's tenant, the notice's), through the owner's definer; undefined
 * when it is not visible there.
 */
export async function readApplicantNotice(
  tx: ContextTransaction,
  noticeId: string,
): Promise<ApplicantNoticeFacts | undefined> {
  const result = await tx.execute<{
    notice_id: string;
    tenant_id: string;
    kind: string;
    person_id: string;
    application_id: string;
    application_number: string;
  }>(
    sql`SELECT n.notice_id::text, n.tenant_id::text, n.kind, n.person_id::text,
               n.application_id::text, n.application_number
          FROM admissions.applicant_notice(${noticeId}::uuid) n`,
  );
  const row = result.rows[0];
  if (row === undefined || !isKind(row.kind)) return undefined;
  return {
    noticeId: row.notice_id,
    tenantId: row.tenant_id,
    kind: row.kind,
    personId: row.person_id,
    applicationId: row.application_id,
    applicationNumber: row.application_number,
  };
}
