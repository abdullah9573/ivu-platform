import { NotFoundException } from '@nestjs/common';
import {
  DEFAULT_LEAD_DAILY_CAP,
  type LeadDailyCap,
  type SetLeadDailyCapRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { leadProblem } from './lead-errors.js';
import type { LeadCaller, LeadWrite } from './lead-access.js';

// The per-tenant daily lead limit (Milestone 1 task 23b; owner decisions
// 2026-12-22 and 2026-12-23; SRS OPS-02, TEN-01, SEC-08). HQ reads and
// changes a franchise's limit; the lead guard reads it when a lead is
// created (migration 20261229200300).
//
// - Read: the latest version of admissions.lead_daily_caps for the
//   tenant, else the default of 500 (version 0).
// - Change: admissions.set_lead_daily_cap() checks in the database that the
//   caller is HQ with `franchise.lifecycle.activate` on the tenant, refuses
//   a stale version (409 `admissions.version_conflict`) and writes the next
//   version under the tenant's lead lock (advisory key 11). The change is
//   audited in the same transaction on the franchise's stream, with the
//   old and the new limit; the person is the event's actor.
//
// The tenant is the path's, checked by the policy guard against OpenFGA and
// here against the caller's server-side scope, which must hold HQ (TEN-01;
// 404 otherwise, API-2).

/** A daily-limit change, with the limit in force afterwards. */
export interface LeadDailyCapOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly cap: LeadDailyCap;
}

/** HQ's own scope, which must hold HQ and the franchise; anyone else gets 404. */
export function hqLeadCapContext(caller: LeadCaller, tenantId: string): TransactionContext {
  if (
    tenantId === HQ_TENANT_ID ||
    !caller.tenantIds.includes(HQ_TENANT_ID) ||
    !caller.tenantIds.includes(tenantId)
  ) {
    throw new NotFoundException();
  }
  return { tenantIds: [...caller.tenantIds], personId: caller.personId, scopeAll: false };
}

async function readCap(tx: ContextTransaction, tenantId: string): Promise<LeadDailyCap> {
  const { rows } = await tx.execute<{
    version: number;
    daily_cap: number;
    set_by: string;
    created_at: string | Date;
  }>(
    sql`SELECT c.version, c.daily_cap, c.set_by::text AS set_by, c.created_at
          FROM admissions.lead_daily_caps c
         WHERE c.tenant_id = ${tenantId}::uuid
         ORDER BY c.version DESC
         LIMIT 1`,
  );
  const row = rows[0];
  if (row === undefined) {
    return {
      tenantId,
      dailyCap: DEFAULT_LEAD_DAILY_CAP,
      isDefault: true,
      version: 0,
      setBy: null,
      setAt: null,
    };
  }
  return {
    tenantId,
    dailyCap: Number(row.daily_cap),
    isDefault: false,
    version: Number(row.version),
    setBy: row.set_by,
    setAt: new Date(row.created_at).toISOString(),
  };
}

/** The franchise's daily lead limit in force, for HQ. */
export async function readLeadDailyCap(
  db: Database,
  caller: LeadCaller,
  tenantId: string,
): Promise<LeadDailyCap> {
  const context = hqLeadCapContext(caller, tenantId);
  return withTransactionContext(db, context, (tx) => readCap(tx, tenantId));
}

/** Audits a changed limit with the old and the new value (in the write's transaction). */
async function auditCapChange(
  tx: ContextTransaction,
  request: LeadWrite,
  changed: { old_cap: number; new_cap: number; new_version: number },
): Promise<void> {
  const { caller, tenantId } = request;
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId,
    occurredAt: new Date(),
    category: 'admin',
    action: 'admissions.lead_daily_cap.changed',
    outcome: 'success',
    severity: 'medium',
    actor: { type: 'person', id: caller.personId },
    target: { type: 'core.tenant', id: tenantId, tenantId },
    actingScopeTenantId: HQ_TENANT_ID,
    route: request.idempotency.route.replace(/^[A-Z]+ /, ''),
    ...(correlationId === undefined ? {} : { correlationId }),
    details: {
      kind: 'plain',
      schemaVersion: 1,
      values: {
        previous_cap: Number(changed.old_cap),
        daily_cap: Number(changed.new_cap),
        version: Number(changed.new_version),
      },
    },
  });
}

/**
 * HQ sets a franchise's daily lead limit (1 to 10000) at the version it
 * read; audited with the old and the new limit. Replays answer the limit
 * in force.
 */
export async function setLeadDailyCap(
  db: Database,
  request: LeadWrite & { readonly body: SetLeadDailyCapRequest },
): Promise<LeadDailyCapOutcome> {
  const { caller, tenantId, body } = request;
  const context = hqLeadCapContext(caller, tenantId);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId, principalId: caller.personId },
      async (tx) => {
        const { rows } = await tx.execute<{
          old_cap: number;
          new_cap: number;
          new_version: number;
        }>(
          sql`SELECT s.old_cap, s.new_cap, s.new_version
                FROM admissions.set_lead_daily_cap(${tenantId}::uuid, ${body.dailyCap}::integer,
                                                   ${body.version}::integer) AS s`,
        );
        await auditCapChange(tx, request, rows[0]!);
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.lead_daily_cap',
            resourceId: tenantId,
          },
          value: tenantId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  return { outcome, cap: await readLeadDailyCap(db, caller, tenantId) };
}
