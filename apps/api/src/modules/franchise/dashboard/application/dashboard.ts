import { NotFoundException } from '@nestjs/common';
import type {
  DashboardAttention,
  DashboardTerritory,
  FranchiseDashboard,
  TenantStatus,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { readAdmissionsFunnel } from '../../../admissions/index.js';
import { readBookStatement } from '../../../finance/index.js';
import { currentStaffMembershipIds } from '../../../identity/index.js';
import { readTicketFigures } from '../../../services/index.js';
import { readStudentFigures } from '../../../sis/index.js';
import { readTenantProfile } from '../../../tenancy/index.js';
import { isUuid } from '../../onboarding/application/onboarding-common.js';
import {
  dashboardWindow,
  orderAttention,
  weekEvents,
  type DashboardWindow,
} from '../domain/dashboard-rules.js';

// The franchise dashboard (Milestone 1 task 34; SRS OPS-01, §27 `GET
// /v1/franchises/{id}/dashboard`; milestone rule "read through module
// interfaces (no cross-schema joins)"). The route checks
// `franchise.dashboard.read` on the franchise in the path (franchise_admin
// on its own franchise; an HQ role only if the catalog gives it the code).
// Every read below then runs in the caller's verified scope NARROWED to
// that one franchise (TEN-01: the tenant comes from the path checked
// against server-side membership, never from client data), each module in
// a transaction of its own through its index (D9), so a figure can only
// ever be the franchise's own (OPS-01 "two franchisees see only their own
// figures"). Counts and totals only: no person is named, and the helpdesk
// never counts a safeguarding or sensitive case, a complaint or an appeal.
// Read-only: no idempotency key. A read by HQ (the franchise director holds
// the code from HQ, inherited down; owner decision 2026-12-24) is audited
// on the franchise's stream as data access (TEN-05 "log sensitive access",
// SEC-07); the franchise's own staff reading their dashboard is not.

/** The signed-in caller and their server-side scope. */
export interface DashboardCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** Tenant types that have a franchise dashboard (FMS-01). */
const DASHBOARD_TENANT_TYPES = new Set(['franchise', 'master_franchise']);

/**
 * The caller's scope narrowed to the franchise, or 404 when the franchise is
 * not in it (an object outside the caller's scope is not found, TEN-01).
 */
export function dashboardContext(caller: DashboardCaller, tenantId: string): TransactionContext {
  if (!isUuid(tenantId) || tenantId === HQ_TENANT_ID || !caller.tenantIds.includes(tenantId)) {
    throw new NotFoundException();
  }
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

interface FranchiseFacts {
  readonly contract: FranchiseDashboard['contract'];
  readonly territories: DashboardTerritory[];
  readonly attention: DashboardAttention[];
  readonly checksExpiring: { readonly date: string; readonly count: number }[];
}

/** The franchise's own agreement, territories, checklist and staff checks (one `franchise` transaction). */
async function readFranchiseFacts(
  tx: ContextTransaction,
  tenantId: string,
  window: DashboardWindow,
  membershipIds: readonly string[],
): Promise<FranchiseFacts> {
  const agreement = await tx.execute<{
    status: NonNullable<FranchiseDashboard['contract']>['status'];
    version_id: string | null;
    effective_from: string | null;
    expires_on: string | null;
    renewal_notice_on: string | null;
  }>(
    // The version in force today: the latest signed one already effective.
    sql`SELECT a.status, v.id::text AS version_id, v.effective_from::text,
               v.expires_on::text, v.renewal_notice_on::text
          FROM franchise.agreements a
          LEFT JOIN LATERAL (
            SELECT s.id, s.effective_from, s.expires_on, s.renewal_notice_on
              FROM franchise.agreement_versions s
             WHERE s.tenant_id = a.tenant_id AND s.agreement_id = a.id AND s.status = 'signed'
               AND s.effective_from <= ${window.today}::date
             ORDER BY s.version_no DESC
             LIMIT 1) v ON true
         WHERE a.tenant_id = ${tenantId}::uuid`,
  );
  const contractRow = agreement.rows[0];
  const territories =
    contractRow?.version_id == null
      ? []
      : (
          await tx.execute<{
            country_code: string;
            area_code: string;
            name: string;
            exclusivity: DashboardTerritory['exclusivity'];
          }>(
            sql`SELECT t.country_code, t.area_code, t.name, r.exclusivity
                  FROM franchise.territory_rights r
                  JOIN franchise.territories t ON t.id = r.territory_id
                 WHERE r.tenant_id = ${tenantId}::uuid
                   AND r.agreement_version_id = ${contractRow.version_id}::uuid
                   AND r.valid_from <= ${window.asOf}::timestamptz
                   AND r.valid_to > ${window.asOf}::timestamptz
                 ORDER BY t.country_code, t.area_code
                 LIMIT 200`,
          )
        ).rows.map((row) => ({
          countryCode: row.country_code,
          areaCode: row.area_code,
          name: row.name,
          exclusivity: row.exclusivity,
        }));
  const reopened = await tx.execute<{ count: number }>(
    // A checklist item counts by its latest entry (the table is append-only).
    sql`SELECT count(*)::integer AS count
          FROM (SELECT DISTINCT ON (o.code) o.status
                  FROM franchise.onboarding_tasks o
                 WHERE o.tenant_id = ${tenantId}::uuid
                 ORDER BY o.code, o.recorded_at DESC, o.id DESC) latest
         WHERE latest.status = 'reopened'`,
  );
  // A uuid[] literal of ids read from the database (same form as files).
  const members = `{${membershipIds.join(',')}}`;
  // Staff checks of the current staff only (OPS-05), each by its latest
  // entry per kind. Outcomes are never shown: only whether a check is
  // missing, expired or expiring.
  const checks = await tx.execute<{
    training_missing: number;
    expired: number;
    expired_since: string | null;
    expiring: number;
    expiring_first: string | null;
  }>(
    sql`WITH latest AS (
          SELECT DISTINCT ON (s.membership_id, s.kind) s.membership_id, s.kind, s.outcome,
                 s.expires_on
            FROM franchise.staff_checks s
           WHERE s.tenant_id = ${tenantId}::uuid
             AND s.membership_id = ANY (${members}::uuid[])
           ORDER BY s.membership_id, s.kind, s.recorded_at DESC, s.id DESC
        ), current_passed AS (
          SELECT * FROM latest
           WHERE outcome = 'passed'
             AND (expires_on IS NULL OR expires_on >= ${window.today}::date)
        )
        SELECT
          (SELECT count(*) FROM unnest(${members}::uuid[]) m(id)
            WHERE NOT EXISTS (SELECT 1 FROM current_passed c
                               WHERE c.membership_id = m.id AND c.kind = 'training'))::integer
            AS training_missing,
          (SELECT count(*) FROM latest l
            WHERE l.kind <> 'training' AND l.outcome = 'passed'
              AND l.expires_on < ${window.today}::date)::integer AS expired,
          (SELECT min(l.expires_on)::text FROM latest l
            WHERE l.kind <> 'training' AND l.outcome = 'passed'
              AND l.expires_on < ${window.today}::date) AS expired_since,
          (SELECT count(*) FROM current_passed c
            WHERE c.expires_on < ${window.soonEnd}::date)::integer AS expiring,
          (SELECT min(c.expires_on)::text FROM current_passed c
            WHERE c.expires_on < ${window.soonEnd}::date) AS expiring_first`,
  );
  const expiringDays = await tx.execute<{ date: string; count: number }>(
    sql`SELECT l.expires_on::text AS date, count(*)::integer AS count
          FROM (SELECT DISTINCT ON (s.membership_id, s.kind) s.outcome, s.expires_on
                  FROM franchise.staff_checks s
                 WHERE s.tenant_id = ${tenantId}::uuid
                   AND s.membership_id = ANY (${members}::uuid[])
                 ORDER BY s.membership_id, s.kind, s.recorded_at DESC, s.id DESC) l
         WHERE l.outcome = 'passed'
           AND l.expires_on >= ${window.today}::date AND l.expires_on < ${window.weekEnd}::date
         GROUP BY l.expires_on
         ORDER BY l.expires_on`,
  );
  const check = checks.rows[0];
  // Renewal is due from the notice day while the agreement still runs; an
  // expired or terminated one is not up for renewal (tasks 50 to 52).
  const renewalDue =
    contractRow !== undefined &&
    (contractRow.status === 'signed' || contractRow.status === 'active') &&
    contractRow.renewal_notice_on !== null &&
    contractRow.expires_on !== null &&
    contractRow.renewal_notice_on <= window.today &&
    contractRow.expires_on >= window.today;
  return {
    contract:
      contractRow === undefined
        ? null
        : {
            status: contractRow.status,
            effectiveFrom: contractRow.effective_from,
            expiresOn: contractRow.expires_on,
            renewalNoticeOn: contractRow.renewal_notice_on,
          },
    territories,
    attention: [
      {
        code: 'staff_checks_expired',
        count: check?.expired ?? 0,
        dueOn: check?.expired_since ?? null,
      },
      { code: 'staff_training_missing', count: check?.training_missing ?? 0, dueOn: null },
      {
        code: 'contract_renewal_due',
        count: renewalDue ? 1 : 0,
        dueOn: renewalDue ? contractRow.expires_on : null,
      },
      { code: 'onboarding_tasks_reopened', count: reopened.rows[0]?.count ?? 0, dueOn: null },
      {
        code: 'staff_checks_expiring',
        count: check?.expiring ?? 0,
        dueOn: check?.expiring_first ?? null,
      },
    ],
    checksExpiring: expiringDays.rows,
  };
}

/** Where an HQ read is audited: the writer pool and the route template. */
export interface DashboardAudit {
  readonly writer: Database;
  readonly route: string;
}

/** An HQ read without an audit target: a wiring bug, refused (fail closed). */
class DashboardAuditMissingError extends Error {
  override readonly name = 'DashboardAuditMissingError';
}

/**
 * Audits an HQ caller's read of a franchise's dashboard (ids and codes only,
 * D12), before any figure is read, on the writer pool in the narrowed
 * scope. A franchise's own staff are not audited (their scope holds no HQ).
 * An HQ read without an audit target is refused, so no caller can serve HQ
 * the figures unaudited (TEN-05).
 */
async function auditHqRead(
  caller: DashboardCaller,
  context: TransactionContext,
  tenantId: string,
  audit: DashboardAudit | undefined,
): Promise<void> {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) return;
  if (audit === undefined) throw new DashboardAuditMissingError('an HQ read needs its audit');
  const correlationId = getCorrelationId();
  await withTransactionContext(audit.writer, context, (tx) =>
    writeAuditEvent(tx, {
      tenantId,
      occurredAt: new Date(),
      category: 'data_access',
      action: 'franchise.dashboard.read',
      outcome: 'success',
      severity: 'info',
      actor: { type: 'person', id: caller.personId },
      target: { type: 'core.tenant', id: tenantId, tenantId },
      route: audit.route.replace(/^[A-Z]+ /, ''),
      ...(correlationId === undefined ? {} : { correlationId }),
    }),
  );
}

/**
 * The dashboard of one franchise for the caller, at `now`. 404 when the
 * franchise is outside the caller's scope or is not a franchise. An HQ
 * caller's read is audited first and needs `audit`.
 */
export async function readFranchiseDashboard(
  db: Database,
  caller: DashboardCaller,
  tenantId: string,
  now: Date = new Date(),
  audit?: DashboardAudit,
): Promise<FranchiseDashboard> {
  const context = dashboardContext(caller, tenantId);
  const profile = await withTransactionContext(db, context, (tx) =>
    readTenantProfile(tx, tenantId),
  );
  if (profile === null || !DASHBOARD_TENANT_TYPES.has(profile.type)) {
    throw new NotFoundException();
  }
  await auditHqRead(caller, context, tenantId, audit);
  const window = dashboardWindow(now, profile.timezone);
  const membershipIds = await withTransactionContext(db, context, (tx) =>
    currentStaffMembershipIds(tx, tenantId),
  );
  const facts = await withTransactionContext(db, context, (tx) =>
    readFranchiseFacts(tx, tenantId, window, membershipIds),
  );
  const students = await readStudentFigures(db, context, tenantId, window);
  const funnel = await readAdmissionsFunnel(db, context, tenantId, window);
  const tickets = await readTicketFigures(db, context, tenantId);
  const statement = await readBookStatement(db, context, tenantId, {
    from: window.previousMonthStart,
    to: window.monthStart,
  });
  return {
    tenantId,
    name: profile.name,
    status: profile.status as TenantStatus,
    timezone: profile.timezone,
    asOf: now.toISOString(),
    month: window.month,
    contract: facts.contract,
    territories: facts.territories,
    upNext: orderAttention([
      ...facts.attention,
      { code: 'tickets_past_time_limit', count: tickets.pastTimeLimit, dueOn: null },
    ]),
    figures: {
      activeLearners: students.activeNow,
      activeLearnersChange: students.activeNow - students.activeAtMonthStart,
      newEnrolments: students.enrolledThisMonth,
      openTickets: tickets.open,
      ticketsPastTimeLimit: tickets.pastTimeLimit,
    },
    funnel: {
      enquiries: funnel.enquiries,
      applied: funnel.applied,
      offers: funnel.offers,
      enrolled: students.enrolledThisMonth,
    },
    statement: { month: window.previousMonth, book: 'franchise', totals: statement },
    thisWeek: weekEvents(window, {
      students_start: students.startsThisWeek,
      offer_replies_due: funnel.repliesDueThisWeek,
      staff_checks_expire: facts.checksExpiring,
    }),
  };
}
