import type {
  ListReconciliationItemsQuery,
  ReconciliationAdjustment,
  ReconciliationItem,
  ReconciliationItemPage,
  ReconciliationRun,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  decodeIdCursor,
  pageOf,
  type AlertSink,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { matchStatement } from '../domain/matching.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import type { StatementLineKind } from '../domain/statement-parser.js';
import {
  MAX_RUN_ROWS,
  priorListings,
  readCutoff,
  readMatchLines,
  readMatchPayments,
  readMatchRefunds,
  readStatementFacts,
  saveMatchResult,
  startRun,
  toMatchPayment,
  toMatchRefund,
} from './run-proposal.js';
import { postMatchedLines } from './run-posting.js';
import {
  auditReconciliation,
  lockReconciliation,
  notInBook,
  readAccountFacts,
  reconciliationProblem,
  reconciliationRead,
  reconciliationWrite,
} from './reconciliation-access.js';

// Reconciliation runs (Milestone 1 task 32; FINF-05; database design D6
// "Reconciliation", D16). A finance officer runs the matching of an imported
// statement (matching.ts): the run stores its rule matches (refund lines
// match their refunds since task 54) and the unmatched queue; running again
// before it is posted supersedes the proposal (a late webhook may have
// arrived). A second person posts the run
// after a fresh step-up: the fee and payout lines go to the ledger (Dr
// provider fees or the payout bank account / Cr provider clearing), and the
// database computes provider clearing through the statement's last day and
// flags the run out of balance when it does not net to zero after a payout:
// the alert (an audit event of severity high and an operational alert,
// with ids only). A second person closes the run once no item or
// adjustment is open and, after a payout, clearing is zero.

/** Payments and lines one run reads, at most (defined with the run's reads). */
export { MAX_RUN_ROWS } from './run-proposal.js';

interface RunRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  statement_id: string;
  provider_account_id: string;
  currency: string;
  status: ReconciliationRun['status'];
  requested_by: string;
  approved_by: string | null;
  closed_by: string | null;
  out_of_balance: boolean | null;
  line_count: number;
  matched_count: number;
  open_item_count: number;
  fee_total: string;
  payout_total: string;
  clearing_balance: string;
}

interface AdjustmentRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  item_id: string | null;
  item_difference_minor: string | null;
  amount_minor: string;
  currency: string;
  reason_code: ReconciliationAdjustment['reasonCode'];
  reverses_adjustment_id: string | null;
  status: ReconciliationAdjustment['status'];
  requested_by: string;
  decided_by: string | null;
  journal_entry_id: string | null;
}

/** Maps an adjustment row (shared with adjustments.ts). */
export function toAdjustment(row: AdjustmentRow): ReconciliationAdjustment {
  return {
    id: row.id,
    runId: row.run_id,
    itemId: row.item_id,
    itemDifferenceMinor: row.item_difference_minor,
    amountMinor: row.amount_minor,
    currency: row.currency,
    reasonCode: row.reason_code,
    reversesAdjustmentId: row.reverses_adjustment_id,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    journalEntryId: row.journal_entry_id,
  };
}

/** The columns of an adjustment row, as toAdjustment() reads them. */
export const ADJUSTMENT_COLUMNS = sql`a.id::text AS id, a.run_id::text AS run_id,
  a.item_id::text AS item_id,
  (SELECT i.difference_minor::text FROM finance.reconciliation_items i
    WHERE i.tenant_id = a.tenant_id AND i.id = a.item_id) AS item_difference_minor,
  a.amount_minor::text AS amount_minor, a.currency, a.reason_code,
  a.reverses_adjustment_id::text AS reverses_adjustment_id, a.status,
  a.requested_by::text AS requested_by, a.decided_by::text AS decided_by,
  a.journal_entry_id::text AS journal_entry_id`;

/** Reads one run of the book in a transaction (undefined when not in the book). */
export async function readRunIn(
  tx: ContextTransaction,
  tenantId: string,
  runId: string,
): Promise<ReconciliationRun | undefined> {
  const result = await tx.execute<RunRow>(
    sql`SELECT r.id::text, r.tenant_id::text, r.statement_id::text,
               r.provider_account_id::text, r.currency, r.status, r.requested_by::text,
               r.approved_by::text, r.closed_by::text, r.out_of_balance, s.line_count,
               ((SELECT count(*) FROM finance.reconciliation_matches m
                  WHERE m.tenant_id = r.tenant_id AND m.run_id = r.id)
                + (SELECT count(*) FROM finance.reconciliation_refund_matches m
                    WHERE m.tenant_id = r.tenant_id AND m.run_id = r.id))::integer AS matched_count,
               (SELECT count(*) FROM finance.reconciliation_items i
                 WHERE i.tenant_id = r.tenant_id AND i.run_id = r.id
                   AND finance.reconciliation_item_open(i.tenant_id, i.id))::integer
                 AS open_item_count,
               (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.statement_lines l
                 WHERE l.tenant_id = s.tenant_id AND l.statement_id = s.id
                   AND l.kind = 'fee')::text AS fee_total,
               (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.statement_lines l
                 WHERE l.tenant_id = s.tenant_id AND l.statement_id = s.id
                   AND l.kind = 'payout')::text AS payout_total,
               finance.clearing_balance_through(r.tenant_id, r.provider_account_id,
                                                s.period_end)::text AS clearing_balance
          FROM finance.reconciliation_runs r
          JOIN finance.provider_statements s
            ON s.tenant_id = r.tenant_id AND s.id = r.statement_id
         WHERE r.tenant_id = ${tenantId}::uuid AND r.id = ${runId}::uuid`,
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  const adjustments = await tx.execute<AdjustmentRow>(
    sql`SELECT ${ADJUSTMENT_COLUMNS}
          FROM finance.reconciliation_adjustments a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.run_id = ${runId}::uuid
         ORDER BY a.id
         LIMIT 200`,
  );
  return {
    id: row.id,
    tenantId: row.tenant_id,
    statementId: row.statement_id,
    providerAccountId: row.provider_account_id,
    currency: row.currency,
    status: row.status,
    requestedBy: row.requested_by,
    approvedBy: row.approved_by,
    closedBy: row.closed_by,
    lineCount: row.line_count,
    matchedCount: row.matched_count,
    openItemCount: row.open_item_count,
    feeTotalMinor: row.fee_total,
    payoutTotalMinor: row.payout_total,
    clearingBalanceMinor: row.clearing_balance,
    outOfBalance: row.out_of_balance,
    adjustments: adjustments.rows.map(toAdjustment),
  };
}

/** Reads one run of the book. */
export async function readRun(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  runId: string,
): Promise<ReconciliationRun> {
  const run = await reconciliationRead(db, caller, (tx) => readRunIn(tx, tenantId, runId));
  if (run === undefined) throw reconciliationProblem(notInBook('finance.run_not_found'));
  return run;
}

/** A proposed, posted, closed or replayed run. */
export interface RunOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly run: ReconciliationRun;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<RunOutcome> {
  return {
    outcome,
    run: await readRun(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** Runs the matching of one statement (a proposal; see above). */
export async function runReconciliation(
  db: Database,
  request: FinanceWriteRequest,
  statementId: string,
): Promise<RunOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.reconciliation_run' },
    async (tx) => {
      const statement = await readStatementFacts(tx, request.tenantId, statementId);
      await lockReconciliation(tx, statement.provider_account_id);
      const runId = await startRun(tx, request.tenantId, statementId, statement);
      const listings = priorListings(request.tenantId, statementId, statement);
      const cutoff = await readCutoff(tx, request.tenantId, statement);
      const lines = await readMatchLines(tx, request.tenantId, statementId, statement);
      const payments = await readMatchPayments(
        tx,
        request.tenantId,
        statementId,
        statement,
        lines,
        listings,
      );
      const refunds = await readMatchRefunds(tx, request.tenantId, statementId, statement, lines);
      if (payments.length + lines.length + refunds.length > MAX_RUN_ROWS) {
        throw new ReconciliationError('finance.run_too_large');
      }
      const result = matchStatement({
        openingCutoff: cutoff,
        periodStart: statement.period_start,
        periodEnd: statement.period_end,
        lines,
        payments: payments.map(toMatchPayment),
        refunds: refunds.map(toMatchRefund),
      });
      await saveMatchResult(tx, request.tenantId, runId, statementId, result);
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_run.proposed',
        targetType: 'finance.reconciliation_run',
        targetId: runId,
      });
      return { id: runId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface RunFacts extends Record<string, unknown> {
  status: string;
  statement_id: string;
  provider_account_id: string;
  currency: string;
}

async function runFacts(
  tx: ContextTransaction,
  tenantId: string,
  runId: string,
): Promise<RunFacts> {
  const row = (
    await tx.execute<RunFacts>(
      sql`SELECT r.status, r.statement_id::text, r.provider_account_id::text, r.currency
            FROM finance.reconciliation_runs r
           WHERE r.tenant_id = ${tenantId}::uuid AND r.id = ${runId}::uuid`,
    )
  ).rows[0];
  if (row === undefined) throw notInBook('finance.run_not_found');
  return row;
}

/**
 * Posts a proposed run (a second person after a fresh step-up; the guard
 * refuses the requester and the statement's importer): every fee and payout
 * line goes to the ledger, then the run's status, whose guard computes the
 * clearing balance and the out-of-balance flag. An out-of-balance run raises
 * the alert after the commit.
 */
export async function postRun(
  db: Database,
  request: FinanceWriteRequest,
  runId: string,
  now: () => Date,
  alert: AlertSink,
): Promise<RunOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.reconciliation_run' },
    async (tx) => {
      const first = await runFacts(tx, request.tenantId, runId);
      await lockReconciliation(tx, first.provider_account_id);
      const run = await runFacts(tx, request.tenantId, runId);
      if (run.status !== 'proposed') throw new ReconciliationError('finance.run_not_proposed');
      const account = await readAccountFacts(tx, request.tenantId, run.provider_account_id);
      if (account === undefined) throw new ReconciliationError('finance.statement_account_invalid');
      await postMatchedLines(tx, request, runId, run.currency, account, now);
      const posted = await tx.execute<{ out_of_balance: boolean }>(
        sql`UPDATE finance.reconciliation_runs r SET status = 'posted'
             WHERE r.tenant_id = ${request.tenantId}::uuid AND r.id = ${runId}::uuid
             RETURNING r.out_of_balance`,
      );
      const outOfBalance = posted.rows[0]!.out_of_balance;
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_run.posted',
        targetType: 'finance.reconciliation_run',
        targetId: runId,
      });
      if (outOfBalance) {
        // The alert (FINF-05): on the audit stream, with ids only.
        await auditReconciliation(tx, request, {
          action: 'finance.reconciliation_run.out_of_balance',
          targetType: 'finance.reconciliation_run',
          targetId: runId,
          reasonCode: 'clearing_not_zero',
          outcome: 'failure',
          severity: 'high',
        });
      }
      return { id: runId, value: { outOfBalance } };
    },
  );
  if (!outcome.replayed && outcome.value.outOfBalance) {
    alert({
      source: 'finance',
      code: 'reconciliation-out-of-balance',
      subject: runId,
      message: 'Provider clearing does not net to zero after a payout',
    });
  }
  return reread(db, request, outcome);
}

/**
 * Closes a posted run (a second person after a fresh step-up): the guard
 * refuses it while an item or adjustment is open or, after a payout, while
 * provider clearing does not net to zero through the statement's last day.
 */
export async function closeRun(
  db: Database,
  request: FinanceWriteRequest,
  runId: string,
): Promise<RunOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.reconciliation_run' },
    async (tx) => {
      const first = await runFacts(tx, request.tenantId, runId);
      await lockReconciliation(tx, first.provider_account_id);
      const run = await runFacts(tx, request.tenantId, runId);
      if (run.status !== 'posted') throw new ReconciliationError('finance.run_not_posted');
      await tx.execute(
        sql`UPDATE finance.reconciliation_runs r SET status = 'closed'
             WHERE r.tenant_id = ${request.tenantId}::uuid AND r.id = ${runId}::uuid`,
      );
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_run.closed',
        targetType: 'finance.reconciliation_run',
        targetId: runId,
      });
      return { id: runId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface ItemRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  kind: ReconciliationItem['kind'];
  line_no: number | null;
  line_kind: StatementLineKind | null;
  provider_ref: string | null;
  line_amount_minor: string | null;
  booked_on: string | null;
  payment_id: string | null;
  difference_minor: string;
  currency: string;
  open: boolean;
}

/**
 * One page of the unmatched queue: the items of one run, or of every posted
 * run of the book when no run is named, open by default, in id order.
 */
export async function listItems(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListReconciliationItemsQuery,
): Promise<ReconciliationItemPage> {
  const after = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  const rows = await reconciliationRead(db, caller, async (tx) => {
    const result = await tx.execute<ItemRow>(
      sql`SELECT i.id::text, i.run_id::text, i.kind, i.line_no, l.kind AS line_kind,
                 l.provider_ref, l.amount_minor::text AS line_amount_minor,
                 l.booked_on::text AS booked_on, i.payment_id::text AS payment_id,
                 i.difference_minor::text AS difference_minor, r.currency, o.open
            FROM finance.reconciliation_items i
            JOIN finance.reconciliation_runs r ON r.tenant_id = i.tenant_id AND r.id = i.run_id
            LEFT JOIN finance.statement_lines l
              ON l.tenant_id = i.tenant_id AND l.statement_id = i.statement_id
             AND l.line_no = i.line_no
            CROSS JOIN LATERAL (
              SELECT finance.reconciliation_item_open(i.tenant_id, i.id) AS open) o
           WHERE i.tenant_id = ${tenantId}::uuid
             AND (${query.runId ?? null}::uuid IS NULL
                  AND r.status IN ('posted', 'closed')
                  OR i.run_id = ${query.runId ?? null}::uuid)
             AND o.open = ${query.status === 'open'}
             AND (${after}::uuid IS NULL OR i.id > ${after}::uuid)
           ORDER BY i.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return pageOf(
    rows.map((row): ReconciliationItem => ({
      id: row.id,
      runId: row.run_id,
      kind: row.kind,
      lineNo: row.line_no,
      lineKind: row.line_kind,
      providerRef: row.provider_ref,
      lineAmountMinor: row.line_amount_minor,
      bookedOn: row.booked_on,
      paymentId: row.payment_id,
      differenceMinor: row.difference_minor,
      currency: row.currency,
      status: row.open ? 'open' : 'settled',
    })),
    query.limit,
  );
}
