import { NotFoundException } from '@nestjs/common';
import type {
  LeadDispute,
  LeadDisputeDecision,
  LeadDisputePage,
  LeadDisputeStatus,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { leadProblem } from './lead-errors.js';
import type { LeadCaller, LeadWrite } from './lead-access.js';

// The HQ queue of lead disputes (Milestone 1 task 23; SRS OPS-02 "route
// disputed leads to HQ"; data model 2.6 `lead_disputes`). The rows sit on
// the HQ tenant and hold IDs only; the HQ admissions officer
// (`admissions.lead_dispute.decide`, checked by the policy guard on the HQ
// object) lists them and decides through admissions.decide_lead_dispute(),
// which checks again that the caller has HQ in scope. The franchises never
// read this queue.

/** The transaction context of an HQ dispute route: the HQ tenant only. */
function hqContext(caller: LeadCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: [HQ_TENANT_ID], personId: caller.personId, scopeAll: false };
}

interface DisputeRow extends Record<string, unknown> {
  id: string;
  lead_tenant_id: string;
  lead_id: string;
  other_tenant_id: string;
  other_lead_id: string;
  status: LeadDisputeStatus;
  opened_at: Date | string | null;
  opened_by_tenant_id: string | null;
  decision: LeadDisputeDecision | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
}

const DISPUTE_SELECT = sql`
  SELECT d.id::text AS id, d.lead_tenant_id::text AS lead_tenant_id, d.lead_id::text AS lead_id,
         d.other_tenant_id::text AS other_tenant_id, d.other_lead_id::text AS other_lead_id,
         d.status, d.opened_at, d.opened_by_tenant_id::text AS opened_by_tenant_id, d.decision, d.decided_by::text AS decided_by, d.decided_at, d.created_at
    FROM admissions.lead_disputes d`;

function toDispute(row: DisputeRow): LeadDispute {
  return {
    id: row.id,
    leadTenantId: row.lead_tenant_id,
    leadId: row.lead_id,
    otherTenantId: row.other_tenant_id,
    otherLeadId: row.other_lead_id,
    status: row.status,
    openedAt: row.opened_at === null ? null : new Date(row.opened_at).toISOString(),
    openedByTenantId: row.opened_by_tenant_id,
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function readDisputeIn(tx: ContextTransaction, disputeId: string): Promise<LeadDispute> {
  const result = await tx.execute<DisputeRow>(
    sql`${DISPUTE_SELECT} WHERE d.tenant_id = ${HQ_TENANT_ID}::uuid AND d.id = ${disputeId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return toDispute(row);
}

/** The HQ queue, newest first, in keyset pages (D19). */
export async function listLeadDisputes(
  db: Database,
  caller: LeadCaller,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: LeadDisputeStatus;
  },
): Promise<LeadDisputePage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<DisputeRow>(
      sql`${DISPUTE_SELECT}
           WHERE d.tenant_id = ${HQ_TENANT_ID}::uuid
             ${query.status === undefined ? sql`` : sql`AND d.status = ${query.status}`}
             ${query.beforeId === undefined ? sql`` : sql`AND d.id < ${query.beforeId}::uuid`}
           ORDER BY d.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map(toDispute),
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

/** A dispute decided or replayed, re-read in HQ scope. */
export interface DisputeOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly dispute: LeadDispute;
}

/** HQ decides a dispute: which franchise keeps the person, or both (OPS-02). */
export async function decideLeadDispute(
  db: Database,
  request: Omit<LeadWrite, 'tenantId'> & {
    readonly disputeId: string;
    readonly decision: LeadDisputeDecision;
  },
): Promise<DisputeOutcome> {
  const { caller, disputeId, decision } = request;
  const context = hqContext(caller);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT admissions.decide_lead_dispute(${disputeId}::uuid, ${decision},
                                                    ${getCorrelationId() ?? null}::uuid)`,
        );
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.lead_dispute',
            resourceId: disputeId,
          },
          value: disputeId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  const dispute = await withTransactionContext(db, context, (tx) => readDisputeIn(tx, disputeId));
  return { outcome, dispute };
}
