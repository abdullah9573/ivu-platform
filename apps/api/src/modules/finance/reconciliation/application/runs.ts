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
import { postJournalEntry } from '../../ledger/application/ledger-writes.js';
import {
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { matchStatement, type MatchLine } from '../domain/matching.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import type { StatementLineKind } from '../domain/statement-parser.js';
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

/**
 * Payments and lines one run reads, at most (task 32 security review): a
 * larger run is refused, never queued whole under the account's lock.
 */
export const MAX_RUN_ROWS = 10_000;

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

interface StatementFacts extends Record<string, unknown> {
  provider_account_id: string;
  currency: string;
  period_start: string;
  period_end: string;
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
      const statement = (
        await tx.execute<StatementFacts>(
          sql`SELECT s.provider_account_id::text, s.currency, s.period_start::text,
                     s.period_end::text
                FROM finance.provider_statements s
               WHERE s.tenant_id = ${request.tenantId}::uuid AND s.id = ${statementId}::uuid`,
        )
      ).rows[0];
      if (statement === undefined) throw notInBook('finance.statement_not_found');
      await lockReconciliation(tx, statement.provider_account_id);
      const live = await tx.execute<{ id: string; status: string }>(
        sql`SELECT r.id::text AS id, r.status FROM finance.reconciliation_runs r
             WHERE r.tenant_id = ${request.tenantId}::uuid
               AND r.statement_id = ${statementId}::uuid AND r.status <> 'superseded'`,
      );
      const current = live.rows[0];
      if (current !== undefined && current.status !== 'proposed') {
        throw new ReconciliationError('finance.run_exists');
      }
      if (current !== undefined) {
        await tx.execute(
          sql`UPDATE finance.reconciliation_runs r SET status = 'superseded'
               WHERE r.tenant_id = ${request.tenantId}::uuid AND r.id = ${current.id}::uuid`,
        );
      }
      const runId = (
        await tx.execute<{ id: string }>(
          sql`INSERT INTO finance.reconciliation_runs
                (tenant_id, statement_id, provider_account_id, currency)
              VALUES (${request.tenantId}::uuid, ${statementId}::uuid,
                      ${statement.provider_account_id}::uuid, ${statement.currency})
              RETURNING id::text AS id`,
        )
      ).rows[0]!.id;

      // The lines of posted or closed runs of the account's other statements
      // that already listed a payment (a match, or an item that ties a line
      // to it) or a fee or payout (a match or a relisting item): a later
      // listing of the same movement is compared with the latest of these
      // (each earlier difference is settled before its run closes, and runs
      // post in period order).
      const listings = sql`(
        SELECT m.payment_id, m.statement_id, m.line_no
          FROM finance.reconciliation_matches m
          JOIN finance.reconciliation_runs r ON r.tenant_id = m.tenant_id AND r.id = m.run_id
         WHERE m.tenant_id = ${request.tenantId}::uuid
           AND r.provider_account_id = ${statement.provider_account_id}::uuid
           AND r.statement_id <> ${statementId}::uuid AND r.status IN ('posted', 'closed')
        UNION ALL
        SELECT i.payment_id, i.statement_id, i.line_no
          FROM finance.reconciliation_items i
          JOIN finance.reconciliation_runs r ON r.tenant_id = i.tenant_id AND r.id = i.run_id
         WHERE i.tenant_id = ${request.tenantId}::uuid AND i.line_no IS NOT NULL
           AND i.kind IN ('charge_mismatch', 'charge_already_reconciled')
           AND r.provider_account_id = ${statement.provider_account_id}::uuid
           AND r.statement_id <> ${statementId}::uuid AND r.status IN ('posted', 'closed'))`;
      // The account's approved opening cutoff (the import guard makes the
      // first statement start on it): earlier payments are opening items.
      const cutoff = (
        await tx.execute<{ cutoff: string | null }>(
          sql`SELECT finance.reconciliation_cutoff(${request.tenantId}::uuid,
                       ${statement.provider_account_id}::uuid)::text AS cutoff`,
        )
      ).rows[0]!.cutoff;
      const lines = (
        await tx.execute<{
          line_no: number;
          kind: StatementLineKind;
          provider_ref: string;
          amount_minor: string;
          currency: string;
          booked_on: string;
          earlier_amount: string | null;
          earlier_currency: string | null;
          earlier_booked_on: string | null;
        }>(
          // A fee or payout another posted run already posted (same kind and
          // provider reference) is never posted again (task 32 security
          // review); its most recent listing is compared with this one.
          sql`SELECT l.line_no, l.kind, l.provider_ref, l.amount_minor::text, l.currency,
                     l.booked_on::text, e.amount_minor::text AS earlier_amount,
                     e.currency AS earlier_currency, e.booked_on::text AS earlier_booked_on
                FROM finance.statement_lines l
                LEFT JOIN LATERAL (
                  -- From statement_lines_ref_idx: lines of the same kind and
                  -- reference, then whether a posted run accounted for them.
                  SELECT ol.amount_minor, ol.currency, ol.booked_on
                    FROM finance.statement_lines ol
                    JOIN finance.reconciliation_runs r
                      ON r.tenant_id = ol.tenant_id AND r.statement_id = ol.statement_id
                     AND r.provider_account_id = ${statement.provider_account_id}::uuid
                     AND r.status IN ('posted', 'closed')
                   WHERE l.kind IN ('fee', 'payout')
                     AND ol.tenant_id = l.tenant_id AND ol.kind = l.kind
                     AND ol.provider_ref = l.provider_ref AND ol.statement_id <> l.statement_id
                     AND (EXISTS (SELECT 1 FROM finance.reconciliation_matches om
                                   WHERE om.tenant_id = r.tenant_id AND om.run_id = r.id
                                     AND om.line_no = ol.line_no)
                          OR EXISTS (SELECT 1 FROM finance.reconciliation_items oi
                                      WHERE oi.tenant_id = r.tenant_id AND oi.run_id = r.id
                                        AND oi.line_no = ol.line_no
                                        AND oi.kind = 'line_already_reconciled'))
                   ORDER BY ol.booked_on DESC, ol.line_no DESC
                   LIMIT 1) e ON true
               WHERE l.tenant_id = ${request.tenantId}::uuid
                 AND l.statement_id = ${statementId}::uuid
               ORDER BY l.line_no`,
        )
      ).rows.map((row): MatchLine => ({
        lineNo: row.line_no,
        kind: row.kind,
        providerRef: row.provider_ref,
        amountMinor: BigInt(row.amount_minor),
        currency: row.currency,
        bookedOn: row.booked_on,
        earlierListing:
          row.earlier_amount === null
            ? null
            : {
                amountMinor: BigInt(row.earlier_amount),
                currency: row.earlier_currency!,
                bookedOn: row.earlier_booked_on!,
              },
      }));
      const refs = lines.filter((line) => line.kind === 'charge').map((line) => line.providerRef);
      // The account's payments a charge names, dated inside the period, or
      // dated earlier but never matched or held by a posted run (an opening
      // item before the cutoff, else a late webhook); a run larger than
      // MAX_RUN_ROWS is refused.
      const payments = await tx.execute<{
        id: string;
        provider_payment_ref: string;
        amount_minor: string;
        currency: string;
        payment_date: string;
        reconciled_elsewhere: boolean;
        earlier_amount: string | null;
        earlier_currency: string | null;
        earlier_booked_on: string | null;
      }>(
        sql`SELECT p.id::text, p.provider_payment_ref, p.amount_minor::text, p.currency,
                   p.payment_date::text,
                   -- Matched, or held as any item, by a posted run of another
                   -- statement: never queued or matched twice.
                   (EXISTS (SELECT 1 FROM finance.reconciliation_matches m
                              JOIN finance.reconciliation_runs r
                                ON r.tenant_id = m.tenant_id AND r.id = m.run_id
                             WHERE m.tenant_id = p.tenant_id AND m.payment_id = p.id
                               AND r.statement_id <> ${statementId}::uuid
                               AND r.status IN ('posted', 'closed'))
                    OR EXISTS (SELECT 1 FROM finance.reconciliation_items i
                                 JOIN finance.reconciliation_runs r
                                   ON r.tenant_id = i.tenant_id AND r.id = i.run_id
                                WHERE i.tenant_id = p.tenant_id AND i.payment_id = p.id
                                  AND r.statement_id <> ${statementId}::uuid
                                  AND r.status IN ('posted', 'closed'))) AS reconciled_elsewhere,
                   e.amount_minor::text AS earlier_amount, e.currency AS earlier_currency,
                   e.booked_on::text AS earlier_booked_on
              FROM finance.payments p
              LEFT JOIN LATERAL (
                SELECT ol.amount_minor, ol.currency, ol.booked_on
                  FROM ${listings} x
                  JOIN finance.statement_lines ol
                    ON ol.tenant_id = ${request.tenantId}::uuid
                   AND ol.statement_id = x.statement_id AND ol.line_no = x.line_no
                 WHERE x.payment_id = p.id
                 ORDER BY ol.booked_on DESC, ol.line_no DESC
                 LIMIT 1) e ON true
             WHERE p.tenant_id = ${request.tenantId}::uuid
               AND p.provider_account_id = ${statement.provider_account_id}::uuid
               AND p.status = 'succeeded'
               AND (p.provider_payment_ref = ANY (${sql.param(refs)}::text[])
                    OR p.payment_date BETWEEN ${statement.period_start}::date
                                          AND ${statement.period_end}::date
                    -- Any earlier payment that no posted or closed run ever
                    -- matched or held: by state alone, never by a time
                    -- watermark (task 32 reviews). Before the opening cutoff
                    -- it is an opening item; otherwise its webhook came after
                    -- its own statement's run. The strict sequence makes this
                    -- complete; MAX_RUN_ROWS bounds it.
                    OR (p.payment_date < ${statement.period_start}::date
                        AND NOT EXISTS (
                          SELECT 1 FROM finance.reconciliation_matches m
                            JOIN finance.reconciliation_runs r
                              ON r.tenant_id = m.tenant_id AND r.id = m.run_id
                           WHERE m.tenant_id = p.tenant_id AND m.payment_id = p.id
                             AND r.status IN ('posted', 'closed'))
                        AND NOT EXISTS (
                          SELECT 1 FROM finance.reconciliation_items i
                            JOIN finance.reconciliation_runs r
                              ON r.tenant_id = i.tenant_id AND r.id = i.run_id
                           WHERE i.tenant_id = p.tenant_id AND i.payment_id = p.id
                             AND r.status IN ('posted', 'closed'))))
             ORDER BY p.payment_date, p.id
             LIMIT ${MAX_RUN_ROWS + 1}`,
      );
      // The account's sent or succeeded refunds a refund line names (task 54), and
      // whether a posted or closed run of another statement matched them.
      const refundRefs = lines
        .filter((line) => line.kind === 'refund')
        .map((line) => line.providerRef);
      const refunds =
        refundRefs.length === 0
          ? []
          : (
              await tx.execute<{
                id: string;
                provider_refund_ref: string;
                amount_minor: string;
                currency: string;
                refund_date: string | null;
                reconciled_elsewhere: boolean;
              }>(
                sql`SELECT f.id::text, f.provider_refund_ref, f.amount_minor::text, f.currency,
                           f.refund_date::text,
                           EXISTS (SELECT 1 FROM finance.reconciliation_refund_matches m
                                     JOIN finance.reconciliation_runs r
                                       ON r.tenant_id = m.tenant_id AND r.id = m.run_id
                                    WHERE m.tenant_id = f.tenant_id AND m.refund_id = f.id
                                      AND r.statement_id <> ${statementId}::uuid
                                      AND r.status IN ('posted', 'closed')) AS reconciled_elsewhere
                      FROM finance.refunds f
                     WHERE f.tenant_id = ${request.tenantId}::uuid
                       AND f.provider_account_id = ${statement.provider_account_id}::uuid
                       AND f.status IN ('sent', 'succeeded')
                       AND f.provider_refund_ref = ANY (${sql.param(refundRefs)}::text[])`,
              )
            ).rows;
      if (payments.rows.length + lines.length + refunds.length > MAX_RUN_ROWS) {
        throw new ReconciliationError('finance.run_too_large');
      }
      const result = matchStatement({
        openingCutoff: cutoff,
        periodStart: statement.period_start,
        periodEnd: statement.period_end,
        lines,
        payments: payments.rows.map((row) => ({
          id: row.id,
          providerRef: row.provider_payment_ref,
          amountMinor: BigInt(row.amount_minor),
          currency: row.currency,
          paymentDate: row.payment_date,
          reconciledElsewhere: row.reconciled_elsewhere,
          earlierListing:
            row.earlier_amount === null
              ? null
              : {
                  amountMinor: BigInt(row.earlier_amount),
                  currency: row.earlier_currency!,
                  bookedOn: row.earlier_booked_on!,
                },
        })),
        refunds: refunds.map((row) => ({
          id: row.id,
          providerRef: row.provider_refund_ref,
          amountMinor: BigInt(row.amount_minor),
          currency: row.currency,
          refundDate: row.refund_date,
          reconciledElsewhere: row.reconciled_elsewhere,
        })),
      });
      for (let start = 0; start < result.matches.length; start += 1000) {
        const chunk = result.matches.slice(start, start + 1000);
        await tx.execute(
          sql`INSERT INTO finance.reconciliation_matches
                (tenant_id, run_id, statement_id, line_no, matched_type, payment_id)
              SELECT ${request.tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
                     u.line_no, u.matched_type, u.payment_id
                FROM unnest(${sql.param(chunk.map((match) => match.lineNo))}::integer[],
                            ${sql.param(chunk.map((match) => match.matchedType))}::text[],
                            ${sql.param(chunk.map((match) => match.paymentId))}::uuid[])
                     AS u(line_no, matched_type, payment_id)`,
        );
      }
      for (let start = 0; start < result.refundMatches.length; start += 1000) {
        const chunk = result.refundMatches.slice(start, start + 1000);
        await tx.execute(
          sql`INSERT INTO finance.reconciliation_refund_matches
                (tenant_id, run_id, statement_id, line_no, refund_id)
              SELECT ${request.tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
                     u.line_no, u.refund_id
                FROM unnest(${sql.param(chunk.map((match) => match.lineNo))}::integer[],
                            ${sql.param(chunk.map((match) => match.refundId))}::uuid[])
                     AS u(line_no, refund_id)`,
        );
      }
      for (let start = 0; start < result.items.length; start += 1000) {
        const chunk = result.items.slice(start, start + 1000);
        await tx.execute(
          sql`INSERT INTO finance.reconciliation_items
                (tenant_id, run_id, statement_id, kind, line_no, payment_id, difference_minor)
              SELECT ${request.tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
                     u.kind, u.line_no, u.payment_id, u.difference_minor
                FROM unnest(${sql.param(chunk.map((item) => item.kind))}::text[],
                            ${sql.param(chunk.map((item) => item.lineNo))}::integer[],
                            ${sql.param(chunk.map((item) => item.paymentId))}::uuid[],
                            ${sql.param(chunk.map((item) => item.differenceMinor.toString()))}::bigint[])
                     AS u(kind, line_no, payment_id, difference_minor)`,
        );
      }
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
      const codes = reconciliationAccountCodes(account.provider);
      const postings = await tx.execute<{
        id: string;
        matched_type: 'fee' | 'payout';
        amount_minor: string;
        booked_on: string;
      }>(
        sql`SELECT m.id::text, m.matched_type, l.amount_minor::text, l.booked_on::text
              FROM finance.reconciliation_matches m
              JOIN finance.statement_lines l
                ON l.tenant_id = m.tenant_id AND l.statement_id = m.statement_id
               AND l.line_no = m.line_no
             WHERE m.tenant_id = ${request.tenantId}::uuid AND m.run_id = ${runId}::uuid
               AND m.matched_type IN ('fee', 'payout')
             ORDER BY m.line_no`,
      );
      if (postings.rows.length > 0) {
        const clearing = await ensureLedgerAccount(tx, request.tenantId, run.currency, {
          code: codes.clearing,
          name: 'Payment provider clearing',
          type: 'asset',
        });
        for (const posting of postings.rows) {
          const fee = posting.matched_type === 'fee';
          const debit = await ensureLedgerAccount(tx, request.tenantId, run.currency, {
            code: fee ? codes.fees : codes.payouts,
            name: fee ? 'Payment provider fees' : 'Bank, provider payouts',
            type: fee ? 'expense' : 'asset',
          });
          const amount = BigInt(posting.amount_minor);
          await postJournalEntry(tx, {
            tenantId: request.tenantId,
            idempotencyKey: `recon.match:${posting.id}`,
            effectiveOn: await postingDate(
              tx,
              request.tenantId,
              posting.booked_on,
              account.timeZone,
              now(),
            ),
            kind: fee ? 'adjustment' : 'payout',
            description: fee ? 'Payment provider fee' : 'Payment provider payout',
            source: { module: 'finance', type: 'finance.reconciliation_match', id: posting.id },
            lines: [
              {
                accountId: debit,
                currency: run.currency,
                amountMinor: amount,
                memoCode: posting.matched_type,
              },
              {
                accountId: clearing,
                currency: run.currency,
                amountMinor: -amount,
                memoCode: posting.matched_type,
              },
            ],
          });
        }
      }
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
