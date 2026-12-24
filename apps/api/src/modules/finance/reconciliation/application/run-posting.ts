import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { postJournalEntry } from '../../ledger/application/ledger-writes.js';
import type { FinanceWriteRequest } from '../../shared/application/finance-access.js';
import {
  ensureLedgerAccount,
  postingDate,
  reconciliationAccountCodes,
  type AccountFacts,
} from './reconciliation-access.js';

// The ledger step of posting a run (postRun in runs.ts; Milestone 1 task 32;
// FINF-05, D6), run inside the run's one transaction.

/**
 * Posts every fee and payout line the run matched: Dr provider fees or the
 * payout bank account / Cr provider clearing, one entry a line.
 */
export async function postMatchedLines(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  runId: string,
  currency: string,
  account: AccountFacts,
  now: () => Date,
): Promise<void> {
  const codes = reconciliationAccountCodes(account.provider);
  const postings = await tx.execute<Posting>(
    sql`SELECT m.id::text, m.matched_type, l.amount_minor::text, l.booked_on::text
              FROM finance.reconciliation_matches m
              JOIN finance.statement_lines l
                ON l.tenant_id = m.tenant_id AND l.statement_id = m.statement_id
               AND l.line_no = m.line_no
             WHERE m.tenant_id = ${request.tenantId}::uuid AND m.run_id = ${runId}::uuid
               AND m.matched_type IN ('fee', 'payout')
             ORDER BY m.line_no`,
  );
  if (postings.rows.length === 0) return;
  const clearing = await ensureLedgerAccount(tx, request.tenantId, currency, {
    code: codes.clearing,
    name: 'Payment provider clearing',
    type: 'asset',
  });
  for (const posting of postings.rows) {
    await postMatchedLine(tx, request, posting, { clearing, codes, currency, account, now });
  }
}

/** One fee or payout match, with the line's amount and day. */
interface Posting extends Record<string, unknown> {
  id: string;
  matched_type: 'fee' | 'payout';
  amount_minor: string;
  booked_on: string;
}

/** What every line of one run posts against. */
interface PostingTarget {
  readonly clearing: string;
  readonly codes: ReturnType<typeof reconciliationAccountCodes>;
  readonly currency: string;
  readonly account: AccountFacts;
  readonly now: () => Date;
}

async function postMatchedLine(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  posting: Posting,
  { clearing, codes, currency, account, now }: PostingTarget,
): Promise<void> {
  const fee = posting.matched_type === 'fee';
  const debit = await ensureLedgerAccount(tx, request.tenantId, currency, {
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
        currency,
        amountMinor: amount,
        memoCode: posting.matched_type,
      },
      {
        accountId: clearing,
        currency,
        amountMinor: -amount,
        memoCode: posting.matched_type,
      },
    ],
  });
}
