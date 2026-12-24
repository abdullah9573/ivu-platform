import { sql, type SQL } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import type { MatchLine, MatchPayment, MatchRefund, MatchResult } from '../domain/matching.js';
import type { StatementLineKind } from '../domain/statement-parser.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import { notInBook } from './reconciliation-access.js';

// Steps of a reconciliation run's proposal (runReconciliation in runs.ts;
// Milestone 1 task 32; FINF-05; D6 "Reconciliation"), each run inside the
// run's one transaction, in the order runReconciliation calls them.

/**
 * Payments and lines one run reads, at most (task 32 security review): a
 * larger run is refused, never queued whole under the account's lock.
 */
export const MAX_RUN_ROWS = 10_000;

/** The facts of the statement a run matches. */
export interface StatementFacts extends Record<string, unknown> {
  provider_account_id: string;
  currency: string;
  period_start: string;
  period_end: string;
}

/** Reads the statement to match; refuses one outside the book. */
export async function readStatementFacts(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
): Promise<StatementFacts> {
  const statement = (
    await tx.execute<StatementFacts>(
      sql`SELECT s.provider_account_id::text, s.currency, s.period_start::text,
                     s.period_end::text
                FROM finance.provider_statements s
               WHERE s.tenant_id = ${tenantId}::uuid AND s.id = ${statementId}::uuid`,
    )
  ).rows[0];
  if (statement === undefined) throw notInBook('finance.statement_not_found');
  return statement;
}

/**
 * Supersedes the statement's proposed run, if any (refusing a posted or
 * closed one), and inserts the new run; answers its id.
 */
export async function startRun(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
  statement: StatementFacts,
): Promise<string> {
  const live = await tx.execute<{ id: string; status: string }>(
    sql`SELECT r.id::text AS id, r.status FROM finance.reconciliation_runs r
             WHERE r.tenant_id = ${tenantId}::uuid
               AND r.statement_id = ${statementId}::uuid AND r.status <> 'superseded'`,
  );
  const current = live.rows[0];
  if (current !== undefined && current.status !== 'proposed') {
    throw new ReconciliationError('finance.run_exists');
  }
  if (current !== undefined) {
    await tx.execute(
      sql`UPDATE finance.reconciliation_runs r SET status = 'superseded'
               WHERE r.tenant_id = ${tenantId}::uuid AND r.id = ${current.id}::uuid`,
    );
  }
  return (
    await tx.execute<{ id: string }>(
      sql`INSERT INTO finance.reconciliation_runs
                (tenant_id, statement_id, provider_account_id, currency)
              VALUES (${tenantId}::uuid, ${statementId}::uuid,
                      ${statement.provider_account_id}::uuid, ${statement.currency})
              RETURNING id::text AS id`,
    )
  ).rows[0]!.id;
}

/**
 * The lines of posted or closed runs of the account's other statements
 * that already listed a payment (a match, or an item that ties a line
 * to it) or a fee or payout (a match or a relisting item): a later
 * listing of the same movement is compared with the latest of these
 * (each earlier difference is settled before its run closes, and runs
 * post in period order).
 */
export function priorListings(
  tenantId: string,
  statementId: string,
  statement: StatementFacts,
): SQL {
  return sql`(
        SELECT m.payment_id, m.statement_id, m.line_no
          FROM finance.reconciliation_matches m
          JOIN finance.reconciliation_runs r ON r.tenant_id = m.tenant_id AND r.id = m.run_id
         WHERE m.tenant_id = ${tenantId}::uuid
           AND r.provider_account_id = ${statement.provider_account_id}::uuid
           AND r.statement_id <> ${statementId}::uuid AND r.status IN ('posted', 'closed')
        UNION ALL
        SELECT i.payment_id, i.statement_id, i.line_no
          FROM finance.reconciliation_items i
          JOIN finance.reconciliation_runs r ON r.tenant_id = i.tenant_id AND r.id = i.run_id
         WHERE i.tenant_id = ${tenantId}::uuid AND i.line_no IS NOT NULL
           AND i.kind IN ('charge_mismatch', 'charge_already_reconciled')
           AND r.provider_account_id = ${statement.provider_account_id}::uuid
           AND r.statement_id <> ${statementId}::uuid AND r.status IN ('posted', 'closed'))`;
}

/**
 * The account's approved opening cutoff (the import guard makes the
 * first statement start on it): earlier payments are opening items.
 */
export async function readCutoff(
  tx: ContextTransaction,
  tenantId: string,
  statement: StatementFacts,
): Promise<string | null> {
  return (
    await tx.execute<{ cutoff: string | null }>(
      sql`SELECT finance.reconciliation_cutoff(${tenantId}::uuid,
                       ${statement.provider_account_id}::uuid)::text AS cutoff`,
    )
  ).rows[0]!.cutoff;
}

interface LineRow extends Record<string, unknown> {
  line_no: number;
  kind: StatementLineKind;
  provider_ref: string;
  amount_minor: string;
  currency: string;
  booked_on: string;
  earlier_amount: string | null;
  earlier_currency: string | null;
  earlier_booked_on: string | null;
}

/** Reads the statement's lines, each with its latest earlier listing. */
export async function readMatchLines(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
  statement: StatementFacts,
): Promise<MatchLine[]> {
  return (
    await tx.execute<LineRow>(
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
               WHERE l.tenant_id = ${tenantId}::uuid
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
}

/** A payment row as readMatchPayments() reads it. */
export interface PaymentRow extends Record<string, unknown> {
  id: string;
  provider_payment_ref: string;
  amount_minor: string;
  currency: string;
  payment_date: string;
  reconciled_elsewhere: boolean;
  earlier_amount: string | null;
  earlier_currency: string | null;
  earlier_booked_on: string | null;
}

/**
 * Whether a posted or closed run of another statement matched the payment,
 * or holds it as any item: never queued or matched twice. A fragment of
 * readMatchPayments()'s statement, inlined there unchanged.
 */
function reconciledElsewhere(statementId: string): SQL {
  return sql`(EXISTS (SELECT 1 FROM finance.reconciliation_matches m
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
                                  AND r.status IN ('posted', 'closed')))`;
}

/**
 * The account's payments a charge names, dated inside the period, or
 * dated earlier but never matched or held by a posted run (an opening
 * item before the cutoff, else a late webhook); a run larger than
 * MAX_RUN_ROWS is refused.
 */
export async function readMatchPayments(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
  statement: StatementFacts,
  lines: readonly MatchLine[],
  listings: SQL,
): Promise<PaymentRow[]> {
  const refs = lines.filter((line) => line.kind === 'charge').map((line) => line.providerRef);
  const payments = await tx.execute<PaymentRow>(
    sql`SELECT p.id::text, p.provider_payment_ref, p.amount_minor::text, p.currency,
                   p.payment_date::text,
                   -- Matched, or held as any item, by a posted run of another
                   -- statement: never queued or matched twice.
                   ${reconciledElsewhere(statementId)} AS reconciled_elsewhere,
                   e.amount_minor::text AS earlier_amount, e.currency AS earlier_currency,
                   e.booked_on::text AS earlier_booked_on
              FROM finance.payments p
              LEFT JOIN LATERAL (
                SELECT ol.amount_minor, ol.currency, ol.booked_on
                  FROM ${listings} x
                  JOIN finance.statement_lines ol
                    ON ol.tenant_id = ${tenantId}::uuid
                   AND ol.statement_id = x.statement_id AND ol.line_no = x.line_no
                 WHERE x.payment_id = p.id
                 ORDER BY ol.booked_on DESC, ol.line_no DESC
                 LIMIT 1) e ON true
             WHERE p.tenant_id = ${tenantId}::uuid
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
  return payments.rows;
}

/** Maps a payment row for the matching. */
export function toMatchPayment(row: PaymentRow): MatchPayment {
  return {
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
  };
}

/** A refund row as readMatchRefunds() reads it. */
export interface RefundRow extends Record<string, unknown> {
  id: string;
  provider_refund_ref: string;
  amount_minor: string;
  currency: string;
  refund_date: string | null;
  reconciled_elsewhere: boolean;
}

/**
 * The account's sent or succeeded refunds a refund line names (task 54), and
 * whether a posted or closed run of another statement matched them.
 */
export async function readMatchRefunds(
  tx: ContextTransaction,
  tenantId: string,
  statementId: string,
  statement: StatementFacts,
  lines: readonly MatchLine[],
): Promise<RefundRow[]> {
  const refundRefs = lines.filter((line) => line.kind === 'refund').map((line) => line.providerRef);
  if (refundRefs.length === 0) return [];
  return (
    await tx.execute<RefundRow>(
      sql`SELECT f.id::text, f.provider_refund_ref, f.amount_minor::text, f.currency,
                           f.refund_date::text,
                           EXISTS (SELECT 1 FROM finance.reconciliation_refund_matches m
                                     JOIN finance.reconciliation_runs r
                                       ON r.tenant_id = m.tenant_id AND r.id = m.run_id
                                    WHERE m.tenant_id = f.tenant_id AND m.refund_id = f.id
                                      AND r.statement_id <> ${statementId}::uuid
                                      AND r.status IN ('posted', 'closed')) AS reconciled_elsewhere
                      FROM finance.refunds f
                     WHERE f.tenant_id = ${tenantId}::uuid
                       AND f.provider_account_id = ${statement.provider_account_id}::uuid
                       AND f.status IN ('sent', 'succeeded')
                       AND f.provider_refund_ref = ANY (${sql.param(refundRefs)}::text[])`,
    )
  ).rows;
}

/** Maps a refund row for the matching. */
export function toMatchRefund(row: RefundRow): MatchRefund {
  return {
    id: row.id,
    providerRef: row.provider_refund_ref,
    amountMinor: BigInt(row.amount_minor),
    currency: row.currency,
    refundDate: row.refund_date,
    reconciledElsewhere: row.reconciled_elsewhere,
  };
}

/** Stores the run's matches, refund matches and items, 1000 rows a statement. */
export async function saveMatchResult(
  tx: ContextTransaction,
  tenantId: string,
  runId: string,
  statementId: string,
  result: MatchResult,
): Promise<void> {
  for (let start = 0; start < result.matches.length; start += 1000) {
    const chunk = result.matches.slice(start, start + 1000);
    await tx.execute(
      sql`INSERT INTO finance.reconciliation_matches
                (tenant_id, run_id, statement_id, line_no, matched_type, payment_id)
              SELECT ${tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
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
              SELECT ${tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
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
              SELECT ${tenantId}::uuid, ${runId}::uuid, ${statementId}::uuid,
                     u.kind, u.line_no, u.payment_id, u.difference_minor
                FROM unnest(${sql.param(chunk.map((item) => item.kind))}::text[],
                            ${sql.param(chunk.map((item) => item.lineNo))}::integer[],
                            ${sql.param(chunk.map((item) => item.paymentId))}::uuid[],
                            ${sql.param(chunk.map((item) => item.differenceMinor.toString()))}::bigint[])
                     AS u(kind, line_no, payment_id, difference_minor)`,
    );
  }
}
