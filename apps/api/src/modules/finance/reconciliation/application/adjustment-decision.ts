import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { postJournalEntry, reverseJournalEntry } from '../../ledger/application/ledger-writes.js';
import type { FinanceWriteRequest } from '../../shared/application/finance-access.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import {
  auditReconciliation,
  ensureLedgerAccount,
  notInBook,
  postingDate,
  readAccountFacts,
  reconciliationAccountCodes,
  type AccountFacts,
} from './reconciliation-access.js';

// Steps of an adjustment decision (Milestone 1 task 32; FINF-05, D6, D16),
// each run inside the decision's one transaction (decideAdjustment).

/** The adjustment facts a decision reads, with its run's account and day. */
export interface DecisionRow extends Record<string, unknown> {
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

/** Reads the adjustment to decide; refuses one outside the book. */
export async function readDecisionRow(
  tx: ContextTransaction,
  tenantId: string,
  adjustmentId: string,
): Promise<DecisionRow> {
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
                 WHERE a.tenant_id = ${tenantId}::uuid
                   AND a.id = ${adjustmentId}::uuid`,
    )
  ).rows[0];
  if (row === undefined) throw notInBook('finance.adjustment_not_found');
  return row;
}

/** Rejects a requested adjustment and audits the rejection. */
export async function rejectAdjustment(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  adjustmentId: string,
): Promise<void> {
  await tx.execute(
    sql`UPDATE finance.reconciliation_adjustments a SET status = 'rejected'
               WHERE a.tenant_id = ${request.tenantId}::uuid AND a.id = ${adjustmentId}::uuid`,
  );
  await auditReconciliation(tx, request, {
    action: 'finance.reconciliation_adjustment.rejected',
    targetType: 'finance.reconciliation_adjustment',
    targetId: adjustmentId,
  });
}

/**
 * Posts an approved adjustment's journal entry: the ledger reversal of the
 * original's for a reversal adjustment, otherwise clearing against suspense.
 * Answers null for a zero amount, which settles a date difference only.
 */
export async function postAdjustmentEntry(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  adjustmentId: string,
  adjustment: DecisionRow,
  now: () => Date,
): Promise<string | null> {
  const amount = BigInt(adjustment.amount_minor);
  if (amount === 0n) return null;
  const account = await readAccountFacts(tx, request.tenantId, adjustment.provider_account_id);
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
    return (
      await reverseJournalEntry(tx, {
        tenantId: request.tenantId,
        entryId: adjustment.reverses_entry_id,
        idempotencyKey: `recon.adjustment:${adjustmentId}`,
        effectiveOn,
        reasonCode: 'reconciliation_correction',
      })
    ).entryId;
  }
  return postClearingEntry(tx, request, adjustmentId, adjustment, account, amount, effectiveOn);
}

async function postClearingEntry(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  adjustmentId: string,
  adjustment: DecisionRow,
  account: AccountFacts,
  amount: bigint,
  effectiveOn: string,
): Promise<string> {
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
  return (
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
