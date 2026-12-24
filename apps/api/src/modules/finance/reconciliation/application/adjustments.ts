import type { ReconciliationAdjustment, RequestAdjustmentRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { postJournalEntry, reverseJournalEntry } from '../../ledger/application/ledger-writes.js';
import {
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import {
  auditReconciliation,
  ensureLedgerAccount,
  lockReconciliation,
  notInBook,
  postingDate,
  readAccountFacts,
  reconciliationAccountCodes,
  reconciliationProblem,
  reconciliationRead,
  reconciliationWrite,
} from './reconciliation-access.js';
import { ADJUSTMENT_COLUMNS, toAdjustment } from './runs.js';

// Reconciliation adjustments (Milestone 1 task 32; FINF-05, CMS-FIN-03;
// database design D6 "corrections are reversals", D16). The only way a
// difference is settled: a finance officer requests one for an open item of
// a posted run (or for the run as a whole) with a signed amount and a fixed
// reason; a second person approves it after a fresh step-up, which posts it
// (+ Dr provider clearing / Cr the provider's reconciliation suspense
// account; - the other way; 0 settles a date difference without money) or
// rejects it. A wrong approved adjustment is undone by a reversal
// adjustment, approved the same way, whose posting is the ledger reversal of
// the original's; nothing is ever edited. The guard refuses the requester
// as approver, any change after the decision and any change once the run
// is closed.

const MINOR = /^(?:0|-?[1-9][0-9]{0,14})$/;

async function readAdjustmentIn(
  tx: ContextTransaction,
  tenantId: string,
  adjustmentId: string,
): Promise<ReconciliationAdjustment | undefined> {
  const result = await tx.execute<Parameters<typeof toAdjustment>[0]>(
    sql`SELECT ${ADJUSTMENT_COLUMNS}
          FROM finance.reconciliation_adjustments a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${adjustmentId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toAdjustment(row);
}

/** Reads one adjustment of the book. */
export async function readAdjustment(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  adjustmentId: string,
): Promise<ReconciliationAdjustment> {
  const adjustment = await reconciliationRead(db, caller, (tx) =>
    readAdjustmentIn(tx, tenantId, adjustmentId),
  );
  if (adjustment === undefined) {
    throw reconciliationProblem(notInBook('finance.adjustment_not_found'));
  }
  return adjustment;
}

/** A requested, decided or replayed adjustment. */
export interface AdjustmentOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly adjustment: ReconciliationAdjustment;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<AdjustmentOutcome> {
  return {
    outcome,
    adjustment: await readAdjustment(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** Requests an adjustment on a posted run of the book. */
export async function requestAdjustment(
  db: Database,
  request: FinanceWriteRequest,
  runId: string,
  body: RequestAdjustmentRequest,
): Promise<AdjustmentOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.reconciliation_adjustment' },
    async (tx) => {
      if (!MINOR.test(body.amountMinor))
        throw new ReconciliationError('finance.adjustment_invalid');
      const run = (
        await tx.execute<{ provider_account_id: string; currency: string }>(
          sql`SELECT r.provider_account_id::text, r.currency FROM finance.reconciliation_runs r
               WHERE r.tenant_id = ${request.tenantId}::uuid AND r.id = ${runId}::uuid`,
        )
      ).rows[0];
      if (run === undefined) throw notInBook('finance.run_not_found');
      await lockReconciliation(tx, run.provider_account_id);
      if (body.itemId !== undefined) {
        const item = await tx.execute<{ one: number }>(
          sql`SELECT 1 AS one FROM finance.reconciliation_items i
               WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${body.itemId}::uuid
                 AND i.run_id = ${runId}::uuid`,
        );
        if (item.rows.length === 0) throw notInBook('finance.item_not_found');
      }
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.reconciliation_adjustments
              (tenant_id, run_id, item_id, amount_minor, currency, reason_code,
               reverses_adjustment_id)
            VALUES (${request.tenantId}::uuid, ${runId}::uuid, ${body.itemId ?? null}::uuid,
                    ${body.amountMinor}::bigint, ${run.currency}, ${body.reasonCode},
                    ${body.reversesAdjustmentId ?? null}::uuid)
            RETURNING id::text AS id`,
      );
      const adjustmentId = inserted.rows[0]!.id;
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_adjustment.requested',
        targetType: 'finance.reconciliation_adjustment',
        targetId: adjustmentId,
        reasonCode: body.reasonCode,
      });
      return { id: adjustmentId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface DecisionRow extends Record<string, unknown> {
  status: string;
  run_id: string;
  amount_minor: string;
  currency: string;
  reason_code: string;
  reverses_entry_id: string | null;
  is_reversal: boolean;
  provider_account_id: string;
  period_end: string;
}

/**
 * Approves (and posts) or rejects a requested adjustment: a second person
 * after a fresh step-up; the guard refuses the requester.
 */
export async function decideAdjustment(
  db: Database,
  request: FinanceWriteRequest,
  adjustmentId: string,
  action: 'approve' | 'reject',
  now: () => Date,
): Promise<AdjustmentOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.reconciliation_adjustment' },
    async (tx) => {
      const read = async (): Promise<DecisionRow> => {
        const row = (
          await tx.execute<DecisionRow>(
            sql`SELECT a.status, a.run_id::text, a.amount_minor::text, a.currency,
                       a.reason_code, o.journal_entry_id::text AS reverses_entry_id,
                       a.reverses_adjustment_id IS NOT NULL AS is_reversal,
                       r.provider_account_id::text, s.period_end::text
                  FROM finance.reconciliation_adjustments a
                  JOIN finance.reconciliation_runs r
                    ON r.tenant_id = a.tenant_id AND r.id = a.run_id
                  JOIN finance.provider_statements s
                    ON s.tenant_id = r.tenant_id AND s.id = r.statement_id
                  LEFT JOIN finance.reconciliation_adjustments o
                    ON o.tenant_id = a.tenant_id AND o.id = a.reverses_adjustment_id
                 WHERE a.tenant_id = ${request.tenantId}::uuid
                   AND a.id = ${adjustmentId}::uuid`,
          )
        ).rows[0];
        if (row === undefined) throw notInBook('finance.adjustment_not_found');
        return row;
      };
      await lockReconciliation(tx, (await read()).provider_account_id);
      const adjustment = await read();
      if (adjustment.status !== 'requested') {
        throw new ReconciliationError('finance.adjustment_decided');
      }
      if (action === 'reject') {
        await tx.execute(
          sql`UPDATE finance.reconciliation_adjustments a SET status = 'rejected'
               WHERE a.tenant_id = ${request.tenantId}::uuid AND a.id = ${adjustmentId}::uuid`,
        );
        await auditReconciliation(tx, request, {
          action: 'finance.reconciliation_adjustment.rejected',
          targetType: 'finance.reconciliation_adjustment',
          targetId: adjustmentId,
        });
        return { id: adjustmentId, value: undefined };
      }

      const amount = BigInt(adjustment.amount_minor);
      let entryId: string | null = null;
      if (amount !== 0n) {
        const account = await readAccountFacts(
          tx,
          request.tenantId,
          adjustment.provider_account_id,
        );
        if (account === undefined) {
          throw new ReconciliationError('finance.statement_account_invalid');
        }
        // An adjustment belongs to its statement's last day (the clearing
        // balance through that day counts it), posted then while open.
        const effectiveOn = await postingDate(
          tx,
          request.tenantId,
          adjustment.period_end,
          account.timeZone,
          now(),
        );
        if (adjustment.is_reversal) {
          if (adjustment.reverses_entry_id === null) {
            throw new ReconciliationError('finance.adjustment_invalid');
          }
          entryId = (
            await reverseJournalEntry(tx, {
              tenantId: request.tenantId,
              entryId: adjustment.reverses_entry_id,
              idempotencyKey: `recon.adjustment:${adjustmentId}`,
              effectiveOn,
              reasonCode: 'reconciliation_correction',
            })
          ).entryId;
        } else {
          const codes = reconciliationAccountCodes(account.provider);
          const clearing = await ensureLedgerAccount(tx, request.tenantId, adjustment.currency, {
            code: codes.clearing,
            name: 'Payment provider clearing',
            type: 'asset',
          });
          const suspense = await ensureLedgerAccount(tx, request.tenantId, adjustment.currency, {
            code: codes.suspense,
            name: 'Payment provider reconciliation suspense',
            type: 'asset',
          });
          // + Dr clearing / Cr suspense; - Dr suspense / Cr clearing.
          const [debit, credit] = amount > 0n ? [clearing, suspense] : [suspense, clearing];
          const size = amount > 0n ? amount : -amount;
          entryId = (
            await postJournalEntry(tx, {
              tenantId: request.tenantId,
              idempotencyKey: `recon.adjustment:${adjustmentId}`,
              effectiveOn,
              kind: 'adjustment',
              description: 'Payment provider reconciliation adjustment',
              source: {
                module: 'finance',
                type: 'finance.reconciliation_adjustment',
                id: adjustmentId,
              },
              lines: [
                {
                  accountId: debit,
                  currency: adjustment.currency,
                  amountMinor: size,
                  memoCode: adjustment.reason_code,
                },
                {
                  accountId: credit,
                  currency: adjustment.currency,
                  amountMinor: -size,
                  memoCode: adjustment.reason_code,
                },
              ],
            })
          ).entryId;
        }
      }
      await tx.execute(
        sql`UPDATE finance.reconciliation_adjustments a
               SET status = 'approved', journal_entry_id = ${entryId}::uuid
             WHERE a.tenant_id = ${request.tenantId}::uuid AND a.id = ${adjustmentId}::uuid`,
      );
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_adjustment.approved',
        targetType: 'finance.reconciliation_adjustment',
        targetId: adjustmentId,
        reasonCode: adjustment.reason_code,
      });
      return { id: adjustmentId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
