import type {
  ListRefundRulesQuery,
  ProposeRefundRuleRequest,
  RefundRuleVersion,
  RefundRuleVersionPage,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  decodeIdCursor,
  pageOf,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { readTenantStatus } from '../../../tenancy/index.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  auditFinanceWrite,
  financeContext,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { RefundError } from '../domain/refund-error.js';
import { belowRefundFloor } from '../domain/refund-floor.js';
import { refundProblem, refundRefusalsMapped, refundWrite } from './refund-access.js';

// The franchise refund rules (Milestone 1 task 54; REG-06, CMS-FIN-03;
// milestone Decisions 36, 45; owner decision on PR #61, point (c)). The
// rules of each franchise are versioned rows on the HQ tenant, keyed by the
// franchise: an HQ finance approver (`finance.refund_rules.manage`)
// proposes a version, effective tomorrow or later, and a second HQ finance
// approver approves or rejects it after a fresh step-up, never the proposer
// (the guard checks the permission and the two people again). A refund
// applies the version in force on its invoice's issue date, or the pilot
// default of Decisions 36 when the franchise has none.

interface RuleRow extends Record<string, unknown> {
  id: string;
  rules_tenant_id: string;
  version_no: number;
  effective_from: string;
  pre_term_refund_bp: number;
  pro_rata_until_bp: number;
  status: RefundRuleVersion['status'];
  proposed_by: string;
  decided_by: string | null;
}

const RULE_COLUMNS = sql`r.id::text, r.rules_tenant_id::text, r.version_no,
  r.effective_from::text, r.pre_term_refund_bp, r.pro_rata_until_bp, r.status,
  r.proposed_by::text, r.decided_by::text`;

function toRule(row: RuleRow): RefundRuleVersion {
  return {
    id: row.id,
    rulesTenantId: row.rules_tenant_id,
    versionNo: row.version_no,
    effectiveFrom: row.effective_from,
    preTermRefundBp: row.pre_term_refund_bp,
    proRataUntilBp: row.pro_rata_until_bp,
    status: row.status,
    proposedBy: row.proposed_by,
    decidedBy: row.decided_by,
  };
}

function ruleRead<T>(
  db: Database,
  caller: FinanceCaller,
  work: (tx: ContextTransaction) => Promise<T>,
): Promise<T> {
  return refundRefusalsMapped(() =>
    withTransactionContext(db, financeContext(caller), work, {
      statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
    }),
  );
}

/** Reads one rule version on the HQ tenant (404 when not visible). */
export async function readRefundRule(
  db: Database,
  caller: FinanceCaller,
  versionId: string,
): Promise<RefundRuleVersion> {
  const row = await ruleRead(db, caller, async (tx) => {
    const result = await tx.execute<RuleRow>(
      sql`SELECT ${RULE_COLUMNS} FROM finance.refund_rule_versions r
           WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${versionId}::uuid`,
    );
    return result.rows[0];
  });
  if (row === undefined) throw refundProblem(new RefundError('finance.refund_rule_not_found'));
  return toRule(row);
}

/** One page of a franchise's rule versions, in id order. */
export async function listRefundRules(
  db: Database,
  caller: FinanceCaller,
  rulesTenantId: string,
  query: ListRefundRulesQuery,
): Promise<RefundRuleVersionPage> {
  const after = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  const rows = await ruleRead(db, caller, async (tx) => {
    const result = await tx.execute<RuleRow>(
      sql`SELECT ${RULE_COLUMNS} FROM finance.refund_rule_versions r
           WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
             AND r.rules_tenant_id = ${rulesTenantId}::uuid
             AND (${after}::uuid IS NULL OR r.id > ${after}::uuid)
           ORDER BY r.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return pageOf(rows.map(toRule), query.limit);
}

/** A proposed, decided or replayed rule version. */
export interface RefundRuleOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly rule: RefundRuleVersion;
}

/**
 * Proposes a new version of a franchise's refund rules (the request's book
 * is the HQ tenant). The franchise must be a tenant the caller can see; the
 * guard refuses a caller without `finance.refund_rules.manage` on HQ, a
 * backdated version and a second open proposal for the same franchise.
 */
export async function proposeRefundRule(
  db: Database,
  request: FinanceWriteRequest,
  rulesTenantId: string,
  body: ProposeRefundRuleRequest,
): Promise<RefundRuleOutcome> {
  // The franchise is read from core in a transaction of its own (D9).
  const status = await withTransactionContext(db, financeContext(request.caller), (tx) =>
    readTenantStatus(tx, rulesTenantId),
  );
  if (status === null) throw refundProblem(new RefundError('finance.rules_tenant_not_found'));
  // Never below the pilot default of Decisions 36 (Milestone 2 task 6; the
  // database checks it too, refund_rule_versions_floor).
  if (belowRefundFloor(body.preTermRefundBp, body.proRataUntilBp)) {
    throw refundProblem(new RefundError('finance.refund_rule_below_floor'));
  }
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.refund_rule_version' },
    async (tx) => {
      // One open proposal per franchise (the unique index is the backstop).
      const open = await tx.execute<{ one: number }>(
        sql`SELECT 1 AS one FROM finance.refund_rule_versions r
               WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
                 AND r.rules_tenant_id = ${rulesTenantId}::uuid AND r.status = 'proposed'`,
      );
      if (open.rows.length > 0) throw new RefundError('finance.refund_rule_pending');
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.refund_rule_versions
                (tenant_id, rules_tenant_id, effective_from, pre_term_refund_bp,
                 pro_rata_until_bp)
              VALUES (${HQ_TENANT_ID}::uuid, ${rulesTenantId}::uuid,
                      ${body.effectiveFrom}::date, ${body.preTermRefundBp},
                      ${body.proRataUntilBp})
              RETURNING id::text AS id`,
      );
      const versionId = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.refund_rule_version.proposed',
        targetType: 'finance.refund_rule_version',
        targetId: versionId,
      });
      return { id: versionId, value: undefined };
    },
  );
  return {
    outcome,
    rule: await readRefundRule(db, request.caller, resourceIdOf(outcome)),
  };
}

/**
 * Approves or rejects a proposed rule version: a second HQ finance approver
 * after a fresh step-up; the guard refuses the proposer, a caller without
 * `finance.refund_rules.manage` and an approval after the version's first
 * day.
 */
export async function decideRefundRule(
  db: Database,
  request: FinanceWriteRequest,
  versionId: string,
  action: 'approve' | 'reject',
): Promise<RefundRuleOutcome> {
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.refund_rule_version' },
    async (tx) => {
      const row = (
        await tx.execute<{ status: string }>(
          sql`SELECT r.status FROM finance.refund_rule_versions r
               WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${versionId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RefundError('finance.refund_rule_not_found');
      if (row.status !== 'proposed') throw new RefundError('finance.refund_rule_decided');
      const status = action === 'approve' ? 'approved' : 'rejected';
      await tx.execute(
        sql`UPDATE finance.refund_rule_versions r SET status = ${status}
             WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${versionId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: `finance.refund_rule_version.${status}`,
        targetType: 'finance.refund_rule_version',
        targetId: versionId,
      });
      return { id: versionId, value: undefined };
    },
  );
  return {
    outcome,
    rule: await readRefundRule(db, request.caller, resourceIdOf(outcome)),
  };
}
