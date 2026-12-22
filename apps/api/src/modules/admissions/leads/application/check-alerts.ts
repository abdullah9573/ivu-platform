import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  type AlertSink,
  type ContextTransaction,
} from '../../../../platform/index.js';
import { isCreateThenCheck } from '../domain/lead-rules.js';

// The duplicate check and its alerts, shared by the manual check route and
// the automatic check of the contacted step (Milestone 1 task 23; threat
// model PG-12; security review of PR #75: both paths raise the same alerts).
// Alerts carry IDs and codes only (TOP-8) and are deduplicated per API
// process, so a burst raises one alert, not one per request; every check
// and refusal is still in the audit log.

/** Who ran a check: a counsellor on the check route, or the server on the contacted step. */
export type CheckActor = 'counsellor' | 'automatic';

/**
 * The tenant's checks in a day that raise an early warning: half the daily
 * cap of the database function.
 */
export const DAILY_CHECK_WARNING = 50;

/** One alert per tenant and code in this window. */
const ALERT_WINDOW_MS = 10 * 60 * 1000;
/** The daily warning is raised once per tenant per day. */
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const lastAlert = new Map<string, number>();

function alertDue(key: string, nowMs: number, windowMs: number): boolean {
  const last = lastAlert.get(key);
  if (last !== undefined && nowMs - last < windowMs) return false;
  if (lastAlert.size > 10_000) lastAlert.clear();
  lastAlert.set(key, nowMs);
  return true;
}

/** What a completed check tells the alerts. */
export interface CheckFacts {
  readonly result: 'none' | 'duplicate';
  readonly checksToday: number;
  readonly disputesCapped: boolean;
  readonly createdAt: Date;
  /**
   * When the server recorded the contacted step (its status-history row),
   * never the contact time the counsellor entered, which may be backdated.
   */
  readonly contactRecordedAt: Date | null;
}

/**
 * Runs admissions.check_duplicate_lead() for the lead in the transaction's
 * tenant and reads what the alerts need. The database refuses a lead
 * outside the scope and every limit.
 */
export async function runDuplicateCheck(
  tx: ContextTransaction,
  tenantId: string,
  leadId: string,
): Promise<CheckFacts | undefined> {
  const result = await tx.execute<{
    result: 'none' | 'duplicate';
    checks_today: string | number;
    disputes_capped: boolean;
    created_at: Date | string;
    contact_recorded_at: Date | string | null;
  }>(
    sql`SELECT c.result, c.checks_today, c.disputes_capped, l.created_at,
               (SELECT max(h.created_at) FROM admissions.status_history h
                 WHERE h.tenant_id = l.tenant_id AND h.entity_type = 'admissions.lead'
                   AND h.entity_id = l.id AND h.to_status = 'contacted') AS contact_recorded_at
          FROM admissions.check_duplicate_lead(${leadId}::uuid,
                                               ${getCorrelationId() ?? null}::uuid) c
          JOIN admissions.leads l
            ON l.tenant_id = ${tenantId}::uuid AND l.id = ${leadId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    result: row.result,
    checksToday: Number(row.checks_today),
    disputesCapped: row.disputes_capped === true,
    createdAt: new Date(row.created_at),
    contactRecordedAt: row.contact_recorded_at === null ? null : new Date(row.contact_recorded_at),
  };
}

/** The alerts after a completed check, for both paths. */
export function alertAfterCheck(
  alert: AlertSink,
  input: {
    readonly tenantId: string;
    readonly leadId: string;
    readonly actor: CheckActor;
    readonly facts: CheckFacts;
    readonly now: Date;
  },
): void {
  const { tenantId, leadId, actor, facts, now } = input;
  const nowMs = now.getTime();
  // A check soon after the lead was created is the enumeration pattern
  // (PG-12), for both actors (the actor kind is in the alert). For a manual
  // check, soon after the server recorded the contacted step counts too; the
  // automatic check always runs at that step, so that branch would only be
  // noise for it.
  const soon =
    isCreateThenCheck(facts.createdAt, now) ||
    (actor === 'counsellor' &&
      facts.contactRecordedAt !== null &&
      isCreateThenCheck(facts.contactRecordedAt, now));
  if (soon && alertDue(`${tenantId}/create_then_check/${actor}`, nowMs, ALERT_WINDOW_MS)) {
    alert({
      source: 'admissions',
      code: 'lead-create-then-check',
      subject: `tenant ${tenantId}`,
      message: `lead ${leadId} was checked for duplicates (${actor}) minutes after it was created or contacted`,
    });
  }
  if (facts.disputesCapped && alertDue(`${tenantId}/disputes_capped`, nowMs, ALERT_WINDOW_MS)) {
    alert({
      source: 'admissions',
      code: 'lead-disputes-capped',
      subject: `tenant ${tenantId}`,
      message: `a duplicate of lead ${leadId} (${actor} check) was queued for HQ: a dispute cap was reached`,
    });
  }
  if (
    facts.checksToday >= DAILY_CHECK_WARNING &&
    alertDue(`${tenantId}/checks_high`, nowMs, DAILY_WINDOW_MS)
  ) {
    alert({
      source: 'admissions',
      code: 'lead-duplicate-checks-high',
      subject: `tenant ${tenantId}`,
      message: `the tenant has made ${facts.checksToday} duplicate checks in a day (warning at ${DAILY_CHECK_WARNING})`,
    });
  }
}

/** The alert after a refused check (a limit or cap), for both paths. */
export function alertCheckRefused(
  alert: AlertSink,
  input: {
    readonly tenantId: string;
    readonly leadId: string;
    readonly actor: CheckActor;
    readonly reasonCode: string;
    readonly now: Date;
  },
): void {
  const { tenantId, leadId, actor, reasonCode, now } = input;
  if (!alertDue(`${tenantId}/refused/${reasonCode}`, now.getTime(), ALERT_WINDOW_MS)) return;
  alert({
    source: 'admissions',
    code: 'lead-duplicate-check-refused',
    subject: `tenant ${tenantId}`,
    message: `a duplicate check (${actor}) of lead ${leadId} was refused (${reasonCode})`,
  });
}

/** Forgets every deduplicated alert; for tests that assert an alert in a fresh state. */
export function forgetCheckAlerts(): void {
  lastAlert.clear();
}
