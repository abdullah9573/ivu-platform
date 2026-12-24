import type { Refund } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import { billingAccounts } from '../../invoices/application/billing-accounts.js';
import { postJournalEntry } from '../../ledger/application/ledger-writes.js';
import { parseMinorUnits } from '../../ledger/domain/money.js';
import { civilDate } from '../../payments/application/webhooks.js';
import { PaymentError } from '../../payments/domain/payment-error.js';
import type { PaymentProvider, ProviderRefund } from '../../payments/domain/payment-provider.js';
import { postingDate } from '../../reconciliation/application/reconciliation-access.js';
import {
  auditFinanceWrite,
  financeContext,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { RefundError } from '../domain/refund-error.js';
import { rejectRefundCreditNote } from './refund-credit-notes.js';
import { refundRefusalsMapped } from './refund-access.js';

// Step 3 of a refund (Milestone 1 task 54; Decisions 36; database design
// D6; threat model INT-1): after the approval commits, the provider of the
// original payment receives the refund keyed by our refund id, outside any
// transaction; a short transaction records its answer and, on success, the
// one balanced posting.

interface SendFacts extends Record<string, unknown> {
  status: Refund['status'];
  amount_minor: string;
  currency: string;
  payer_person_id: string;
  provider: string;
  account_ref: string;
  config_secret_ref: string;
  time_zone: string;
  provider_payment_ref: string;
}

async function sendFacts(
  tx: ContextTransaction,
  tenantId: string,
  refundId: string,
  lock: boolean,
): Promise<SendFacts | undefined> {
  const result = await tx.execute<SendFacts>(
    lock
      ? sql`SELECT f.status, f.amount_minor::text, f.currency, f.payer_person_id::text,
                   a.provider, a.account_ref, a.config_secret_ref, a.time_zone,
                   p.provider_payment_ref
              FROM finance.refunds f
              JOIN finance.provider_accounts a
                ON a.tenant_id = f.tenant_id AND a.id = f.provider_account_id
              JOIN finance.payments p ON p.tenant_id = f.tenant_id AND p.id = f.payment_id
             WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${refundId}::uuid
             FOR UPDATE OF f`
      : sql`SELECT f.status, f.amount_minor::text, f.currency, f.payer_person_id::text,
                   a.provider, a.account_ref, a.config_secret_ref, a.time_zone,
                   p.provider_payment_ref
              FROM finance.refunds f
              JOIN finance.provider_accounts a
                ON a.tenant_id = f.tenant_id AND a.id = f.provider_account_id
              JOIN finance.payments p ON p.tenant_id = f.tenant_id AND p.id = f.payment_id
             WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${refundId}::uuid`,
  );
  return result.rows[0];
}

/**
 * Sends an approved (or sent) refund to the provider of the original
 * payment outside any transaction, then records the answer in a short one.
 * Recording is idempotent by state and by the ledger key, so a retry or a
 * concurrent call posts at most once.
 */
export async function settleWithProvider(
  db: Database,
  provider: PaymentProvider,
  request: FinanceWriteRequest,
  refundId: string,
  now: () => Date,
): Promise<void> {
  await refundRefusalsMapped(async () => {
    // The caller is checked again right before the provider call (a replay
    // after a lost grant must not send; task 54 commit review).
    const facts = await withTransactionContext(db, financeContext(request.caller), async (tx) => {
      await tx.execute(
        sql`SELECT finance.require_refund_sender(${request.tenantId}::uuid, ${refundId}::uuid)`,
      );
      return sendFacts(tx, request.tenantId, refundId, false);
    });
    if (facts === undefined) throw new RefundError('finance.refund_not_found');
    if (facts.status !== 'approved' && facts.status !== 'sent') return;
    // Only the original payment's provider can return the money (Decisions 36).
    if (provider.provider === 'none' || provider.provider !== facts.provider) {
      throw new RefundError('finance.payments_not_configured');
    }
    let answer: ProviderRefund;
    try {
      answer = await provider.createRefund({
        refundId,
        accountRef: facts.account_ref,
        configSecretRef: facts.config_secret_ref,
        paymentRef: facts.provider_payment_ref,
        amountMinor: parseMinorUnits(facts.amount_minor),
        currency: facts.currency,
      });
    } catch (error) {
      if (error instanceof PaymentError) throw error;
      // The refund stays approved; POST .../send asks again (same refund id).
      throw new RefundError('finance.payment_provider_unavailable');
    }
    await withTransactionContext(db, financeContext(request.caller), (tx) =>
      recordProviderAnswer(tx, request, refundId, answer, now()),
    );
  });
}

/** Audits one outcome of the refund (codes and ids only). */
async function auditRefund(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  facts: SendFacts,
  action: string,
): Promise<void> {
  await auditFinanceWrite(tx, request, {
    action,
    targetType: 'finance.refund',
    targetId: refundId,
    subjectPersonId: facts.payer_person_id,
  });
}

async function recordProviderAnswer(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  answer: ProviderRefund,
  now: Date,
): Promise<void> {
  const facts = await sendFacts(tx, request.tenantId, refundId, true);
  if (facts === undefined) throw new RefundError('finance.refund_not_found');
  // Someone else recorded it meanwhile, or nothing changed: nothing to do.
  if (facts.status !== 'approved' && facts.status !== 'sent') return;
  if (answer.status === 'pending' && facts.status === 'sent') return;
  if (answer.status === 'pending' || answer.status === 'failed') {
    const status = answer.status === 'pending' ? 'sent' : 'failed';
    await tx.execute(
      sql`UPDATE finance.refunds f
             SET status = ${status},
                 provider_refund_ref = coalesce(f.provider_refund_ref, ${answer.providerRefundRef})
           WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
    );
    await auditRefund(tx, request, refundId, facts, `finance.refund.${status}`);
    // A failed refund takes its unpaid-rest credit note with it (Milestone 2
    // task 6): the note is issued only for a succeeded refund.
    if (status === 'failed') {
      await rejectRefundCreditNote(tx, request, refundId, facts.payer_person_id, 'refund_failed');
    }
    return;
  }
  await recordSucceeded(tx, request, refundId, facts, answer, now);
}

/**
 * Records a succeeded refund: the refund date is the provider's completion
 * day in the book's zone (the statement shows it); the posting is dated on
 * it while its period is open, else on the processing day (as payments,
 * task 31).
 */
async function recordSucceeded(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  facts: SendFacts,
  answer: ProviderRefund,
  now: Date,
): Promise<void> {
  const refundDate = civilDate(answer.completedAt ?? now, facts.time_zone);
  const effectiveOn = await postingDate(tx, request.tenantId, refundDate, facts.time_zone, now);
  const entryId = await postRefundEntry(tx, request, refundId, facts, effectiveOn);
  await tx.execute(
    sql`UPDATE finance.refunds f
           SET status = 'succeeded',
               provider_refund_ref = coalesce(f.provider_refund_ref, ${answer.providerRefundRef}),
               refund_date = ${refundDate}::date, journal_entry_id = ${entryId}::uuid
         WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
  );
  await auditRefund(tx, request, refundId, facts, 'finance.refund.succeeded');
}

/**
 * Posts the refund, the reverse of the invoice's credits and of the
 * payment's cash (D6): Dr deferred tuition revenue, fee revenue and tax
 * payable / Cr provider clearing; a zero side is left out. Returns the
 * journal entry id.
 */
async function postRefundEntry(
  tx: ContextTransaction,
  request: FinanceWriteRequest,
  refundId: string,
  facts: SendFacts,
  effectiveOn: string,
): Promise<string> {
  const amount = parseMinorUnits(facts.amount_minor);
  const split = (
    await tx.execute<{ tuition_minor: string; fee_minor: string; tax_minor: string }>(
      sql`SELECT s.tuition_minor::text, s.fee_minor::text, s.tax_minor::text
            FROM finance.refund_posting_split(${request.tenantId}::uuid, ${refundId}::uuid) s`,
    )
  ).rows[0]!;
  const accounts = await billingAccounts(
    tx,
    request.tenantId,
    facts.payer_person_id,
    facts.currency,
  );
  const clearing = (
    await tx.execute<{ id: string }>(
      sql`SELECT a.id::text AS id FROM finance.ledger_accounts a
           WHERE a.tenant_id = ${request.tenantId}::uuid
             AND a.code = ${`provider_clearing.${facts.provider}`}
             AND a.currency = ${facts.currency}`,
    )
  ).rows[0]?.id;
  if (clearing === undefined) throw new RefundError('finance.refund_posting_mismatch');
  const debits = [
    { accountId: accounts.deferredTuition, amount: BigInt(split.tuition_minor), memo: 'tuition' },
    { accountId: accounts.feeRevenue, amount: BigInt(split.fee_minor), memo: 'fees' },
    { accountId: accounts.taxPayable, amount: BigInt(split.tax_minor), memo: 'tax' },
  ].filter((line) => line.amount !== 0n);
  const posted = await postJournalEntry(tx, {
    tenantId: request.tenantId,
    idempotencyKey: `finance.refund:${refundId}`,
    effectiveOn,
    kind: 'refund',
    description: 'Refund to the original payment method',
    source: { module: 'finance', type: 'finance.refund', id: refundId },
    lines: [
      ...debits.map((line) => ({
        accountId: line.accountId,
        currency: facts.currency,
        amountMinor: line.amount,
        memoCode: line.memo,
      })),
      { accountId: clearing, currency: facts.currency, amountMinor: -amount, memoCode: 'refund' },
    ],
  });
  return posted.entryId;
}
