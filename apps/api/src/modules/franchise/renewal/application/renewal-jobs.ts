import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  RENEWAL_NOTICE_KINDS,
  withTransactionContext,
  writeOutboxEvent,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type RenewalNoticeKind,
  type TransactionContext,
} from '../../../../platform/index.js';

// The renewal work of the worker (Milestone 1 task 50, go-live gate (e);
// SRS FMS-10 "notify owners before expiry"; migration 20261228900200):
//
// - `franchise-renewal-reminders` (daily): franchise.run_renewal_reminders()
//   sends, for every live franchise's current agreement version, the
//   latest reminder due (the renewal notice date, then 90, 30 and 7 days
//   before expiry; the day after a lapse to HQ only), each at most once per
//   version and milestone whatever the job reruns, and opens the renewal
//   case at the first one; a lapse whose expiry is still unrecorded after
//   7 days raises an operational alert every day;
// - `franchise-remediation-escalation` (daily): an overdue remediation item
//   of an open case is escalated to HQ (and its owner) once;
// - `franchise-renewal-notices` (every minute): each queued notice is
//   published as a core outbox event on its tenant in a core transaction of
//   its own (D9), then marked published in a franchise transaction; task
//   7's notification triggers send one email and one in-app notice per
//   notice (the delivery key names it, so a crash in between sends once).
//
// The definers answer ids, codes and counts only; alerts carry ids only
// (TOP-8). A reminder that found nobody to tell raises an alert.

/** The worker's listing transactions: no tenant scope is needed by the definers. */
const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};

/** A notice is published on its tenant, whose staff link lets the email job read the address. */
function noticeContext(tenantId: string): TransactionContext {
  return { tenantIds: [tenantId], personId: null, scopeAll: false };
}

/** Notices published per page. */
export const RENEWAL_NOTICE_BATCH = 100;

/** At most this many pages per run, so one run stays short. */
const MAX_NOTICE_PAGES = 20;

/** Days after a lapse after which an unrecorded expiry alerts HQ again, daily. */
export const UNRECORDED_EXPIRY_DAYS = 7;

/** Options of the daily runs. */
export interface RenewalRunOptions {
  readonly alert: AlertSink;
  /** The clock (UTC); defaults to the system clock. */
  readonly now?: () => Date;
}

function todayOf(options: RenewalRunOptions): string {
  return (options.now ?? (() => new Date()))().toISOString().slice(0, 10);
}

/**
 * Sends the renewal reminders due today. Returns how many it sent. Safe to
 * rerun: each reminder exists once per version and milestone.
 */
export async function runRenewalReminders(
  pool: Pick<pg.Pool, 'query'>,
  options: RenewalRunOptions,
): Promise<number> {
  const result = await pool.query<{ tenant_id: string; milestone: string; notices: number }>(
    'SELECT r.tenant_id::text, r.milestone, r.notices FROM franchise.run_renewal_reminders($1::date) r',
    [todayOf(options)],
  );
  for (const row of result.rows) {
    if (row.notices === 0) {
      options.alert({
        source: 'franchise',
        code: 'renewal-reminder-no-recipient',
        subject: row.tenant_id,
        message: `renewal reminder (${row.milestone}) found no owner or HQ recipient`,
      });
    }
  }
  // A lapse nobody has recorded as an expiry for a week alerts HQ again,
  // every day until two HQ people record it (the gate already refuses new
  // sales and enrolments meanwhile).
  const unrecorded = await pool.query<{ tenant_id: string }>(
    'SELECT u.tenant_id::text FROM franchise.unrecorded_expiries($1::date, $2::int) u',
    [todayOf(options), UNRECORDED_EXPIRY_DAYS],
  );
  for (const row of unrecorded.rows) {
    options.alert({
      source: 'franchise',
      code: 'agreement-expiry-unrecorded',
      subject: row.tenant_id,
      message: `agreement lapsed ${UNRECORDED_EXPIRY_DAYS} or more days ago and the expiry is not recorded`,
    });
  }
  return result.rows.length;
}

/**
 * Escalates the remediation items that became overdue to HQ, once each.
 * Returns how many it escalated.
 */
export async function escalateOverdueRemediation(
  pool: Pick<pg.Pool, 'query'>,
  options: RenewalRunOptions,
): Promise<number> {
  const result = await pool.query<{ tenant_id: string; item_id: string; notices: number }>(
    `SELECT e.tenant_id::text, e.item_id::text, e.notices
       FROM franchise.escalate_overdue_remediation($1::date) e`,
    [todayOf(options)],
  );
  for (const row of result.rows) {
    if (row.notices === 0) {
      options.alert({
        source: 'franchise',
        code: 'remediation-escalation-no-recipient',
        subject: row.item_id,
        message: 'overdue remediation item found no HQ recipient',
      });
    }
  }
  return result.rows.length;
}

function isKind(kind: string): kind is RenewalNoticeKind {
  return (RENEWAL_NOTICE_KINDS as readonly string[]).includes(kind);
}

/**
 * Publishes the pending renewal notices, oldest first, each in its own pair
 * of transactions (core outbox, then the franchise mark). Returns how many
 * it published. A notice that fails is alerted (its id only) and skipped,
 * so it never holds back the later ones (security review of task 50); the
 * run then stops after its page, and the next run retries it.
 */
export async function publishRenewalNotices(
  db: Database,
  alert?: AlertSink,
  batchSize = RENEWAL_NOTICE_BATCH,
): Promise<number> {
  let total = 0;
  for (let page = 0; page < MAX_NOTICE_PAGES; page += 1) {
    const pending = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
      const result = await tx.execute<{ notice_id: string; tenant_id: string; kind: string }>(
        sql`SELECT p.notice_id::text, p.tenant_id::text, p.kind
              FROM franchise.pending_renewal_notices(${batchSize}::integer) p`,
      );
      return result.rows;
    });
    let failed = false;
    for (const notice of pending) {
      try {
        // The table's check holds the same list; an unknown kind is a bug.
        if (!isKind(notice.kind)) throw new Error('franchise.notice_kind_unknown');
        const kind = notice.kind;
        await withTransactionContext(db, noticeContext(notice.tenant_id), (tx) =>
          writeOutboxEvent(tx, {
            tenantId: notice.tenant_id,
            actor: { type: 'system' },
            eventType: `franchise.renewal_notice.${kind}`,
            aggregateType: 'franchise.renewal_notice',
            aggregateId: notice.notice_id,
            payload: { notice_id: notice.notice_id },
          }),
        );
        await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
          tx.execute(
            sql`SELECT franchise.mark_renewal_notice_published(${notice.notice_id}::uuid)`,
          ),
        );
        total += 1;
      } catch {
        failed = true;
        alert?.({
          source: 'franchise',
          code: 'renewal-notice-publish-failed',
          subject: notice.notice_id,
          message: 'renewal notice could not be published; retried on the next run',
        });
      }
    }
    if (failed || pending.length < batchSize) break;
  }
  return total;
}

/** One renewal notice as its notification job re-reads it (ids and counts only). */
export interface RenewalNoticeFacts {
  readonly noticeId: string;
  /** The tenant the message goes out on (the franchise or HQ). */
  readonly tenantId: string;
  readonly kind: RenewalNoticeKind;
  readonly personId: string;
  /** The agreement version (a reminder or lapse) or the remediation item. */
  readonly subjectRef: string;
  /** Days left before expiry on the day a reminder fell due; null for the others. */
  readonly daysLeft: number | null;
}

/**
 * Reads one notice in the notification job's transaction (scope: the
 * event's tenant, the notice's), through the owner's definer; undefined
 * when it is not visible there.
 */
export async function readRenewalNotice(
  tx: ContextTransaction,
  noticeId: string,
): Promise<RenewalNoticeFacts | undefined> {
  const result = await tx.execute<{
    notice_id: string;
    tenant_id: string;
    kind: string;
    person_id: string;
    subject_ref: string;
    days_left: number | null;
  }>(
    sql`SELECT n.notice_id::text, n.tenant_id::text, n.kind, n.person_id::text,
               n.subject_ref::text, n.days_left
          FROM franchise.renewal_notice(${noticeId}::uuid) n`,
  );
  const row = result.rows[0];
  if (row === undefined || !isKind(row.kind)) return undefined;
  return {
    noticeId: row.notice_id,
    tenantId: row.tenant_id,
    kind: row.kind,
    personId: row.person_id,
    subjectRef: row.subject_ref,
    daysLeft: row.days_left,
  };
}
