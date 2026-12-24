import {
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ListRefundsQuery, Refund, RefundPage, RequestRefundRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  decodeIdCursor,
  executeIdempotent,
  pageOf,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { readIntakeFacts } from '../../../sis/index.js';
import { billingAccounts } from '../../invoices/application/billing-accounts.js';
import { postJournalEntry } from '../../ledger/application/ledger-writes.js';
import { parseMinorUnits } from '../../ledger/domain/money.js';
import { civilDate } from '../../payments/application/webhooks.js';
import { PaymentError, paymentErrorOf } from '../../payments/domain/payment-error.js';
import type { PaymentProvider, ProviderRefund } from '../../payments/domain/payment-provider.js';
import { postingDate } from '../../reconciliation/application/reconciliation-access.js';
import {
  FINANCE_READ_TIMEOUT_MS,
  auditFinanceWrite,
  financeContext,
  financeProblem,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { REFUND_ERROR_STATUS, RefundError, refundErrorOf } from '../domain/refund-error.js';

// Refunds with dual approval (Milestone 1 task 54; CMS-FIN-03, FINF-04,
// REG-06; milestone Decisions 36, 43; database design D6, D16; threat model
// API-2, API-5, INT-1).
//
// 1. A finance officer of the book (`finance.refund.request`) requests a
//    refund of one succeeded payment with an amount and a reason code; for
//    a withdrawal also its day, and the server reads the term from the
//    invoice's tuition intake (sis, its own transaction, D9). The guard
//    sets the invoice, the payer, the original payment method, the rules
//    in force and the amounts, and refuses a refund above the rules or
//    above what is left of the captured amount.
// 2. A second person (`finance.refund.approve`, after a fresh step-up),
//    never the requester or the payer, approves or rejects it; the guard
//    checks the limits again under the invoice's lock.
// 3. After that commit, outside any transaction, the provider of the
//    original payment receives the refund keyed by our refund id (a retry
//    never refunds twice); a short transaction records its answer: `sent`
//    while pending, `failed`, or `succeeded` with the one balanced posting
//    (Cr provider clearing / Dr deferred tuition revenue, fee revenue and
//    tax payable, ledger key `finance.refund:<id>`) and the refund date the
//    provider's statement shows. POST .../send asks again for a refund
//    that is still approved or sent.
//
// Every request, decision and outcome writes an audit event (codes and ids
// only); refusals are fixed codes, never the database message.
//
// TODO(M1-29): take the withdrawal day from the student's withdrawal record
// once course and program withdrawals exist; until then the finance officer
// states it and the approver checks it.
// TODO(M1-51): on the HQ book, HQ default tuition applies HQ's refund rules;
// apply the rules of the student's franchise through the student-tenant
// links of task 28 when the exit work settles refund obligations under each
// franchise's rules (decision log 2026-12-24, task 54).

/** Turns a refund or finance refusal into a fixed problem. */
export function refundProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  const payment = paymentErrorOf(error);
  const known =
    refundErrorOf(error) ??
    (payment !== undefined &&
    (payment.code === 'finance.payments_not_configured' ||
      payment.code === 'finance.payment_provider_unavailable')
      ? new RefundError(payment.code)
      : undefined);
  if (known === undefined) return financeProblem(error);
  const body = { code: known.code };
  switch (REFUND_ERROR_STATUS[known.code]) {
    case 403:
      return new ForbiddenException(body);
    case 404:
      // Never says whether another book's payment or refund exists (TEN-01).
      return new NotFoundException();
    case 409:
      return new ConflictException(body);
    case 422:
      return new UnprocessableEntityException(body);
    case 503:
      return new ServiceUnavailableException(body);
    default:
      return new InternalServerErrorException(body);
  }
}

/** Runs `work` and maps its refusals (refundProblem). */
export async function refundRefusalsMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw refundProblem(error);
  }
}

/** Runs one refund write at most once per key in finance's key table (SRS §19, D13). */
export function refundWrite<T>(
  db: Database,
  request: FinanceWriteRequest,
  result: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<{ readonly id: string; readonly value: T }>,
): Promise<IdempotentOutcome<T>> {
  return refundRefusalsMapped(() =>
    executeIdempotent(
      db,
      financeContext(request.caller),
      { ...request.idempotency, tenantId: request.tenantId, principalId: request.caller.personId },
      async (tx) => {
        const { id, value } = await work(tx);
        return { result: { ...result, resourceId: id }, value };
      },
      { keySchema: 'finance' },
    ),
  );
}

/** Runs a read in the caller's scope with the finance read timeout. */
function refundRead<T>(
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

interface RefundRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  payment_id: string;
  invoice_id: string;
  amount_minor: string;
  currency: string;
  reason_code: Refund['reasonCode'];
  withdrawn_on: string | null;
  term_starts_on: string | null;
  term_ends_on: string | null;
  rule_version_id: string | null;
  entitlement_minor: string;
  allowance_minor: string;
  status: Refund['status'];
  requested_by: string;
  decided_by: string | null;
  refund_date: string | null;
  journal_entry_id: string | null;
}

const REFUND_COLUMNS = sql`f.id::text, f.tenant_id::text, f.payment_id::text,
  f.invoice_id::text, f.amount_minor::text, f.currency, f.reason_code, f.withdrawn_on::text,
  f.term_starts_on::text, f.term_ends_on::text, f.rule_version_id::text,
  f.entitlement_minor::text, f.allowance_minor::text, f.status, f.requested_by::text,
  f.decided_by::text, f.refund_date::text, f.journal_entry_id::text`;

function toRefund(row: RefundRow): Refund {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paymentId: row.payment_id,
    invoiceId: row.invoice_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    reasonCode: row.reason_code,
    withdrawnOn: row.withdrawn_on,
    termStartsOn: row.term_starts_on,
    termEndsOn: row.term_ends_on,
    ruleVersionId: row.rule_version_id,
    entitlementMinor: row.entitlement_minor,
    allowanceMinor: row.allowance_minor,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    refundDate: row.refund_date,
    journalEntryId: row.journal_entry_id,
  };
}

async function readRefundIn(
  tx: ContextTransaction,
  tenantId: string,
  refundId: string,
): Promise<Refund | undefined> {
  const result = await tx.execute<RefundRow>(
    sql`SELECT ${REFUND_COLUMNS} FROM finance.refunds f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.id = ${refundId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRefund(row);
}

/** Reads one refund of the book (404 outside it). */
export async function readRefund(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  refundId: string,
): Promise<Refund> {
  const refund = await refundRead(db, caller, (tx) => readRefundIn(tx, tenantId, refundId));
  if (refund === undefined) throw refundProblem(new RefundError('finance.refund_not_found'));
  return refund;
}

/** One page of the book's refunds in id order, optionally of one status. */
export async function listRefunds(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListRefundsQuery,
): Promise<RefundPage> {
  const after = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  const rows = await refundRead(db, caller, async (tx) => {
    const result = await tx.execute<RefundRow>(
      sql`SELECT ${REFUND_COLUMNS} FROM finance.refunds f
           WHERE f.tenant_id = ${tenantId}::uuid
             AND (${query.status ?? null}::text IS NULL OR f.status = ${query.status ?? null})
             AND (${after}::uuid IS NULL OR f.id > ${after}::uuid)
           ORDER BY f.id
           LIMIT ${query.limit + 1}`,
    );
    return result.rows;
  });
  return pageOf(rows.map(toRefund), query.limit);
}

/** A requested, decided, sent or replayed refund. */
export interface RefundOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly refund: Refund;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<RefundOutcome> {
  return {
    outcome,
    refund: await readRefund(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** The term of a withdrawal: the session of the invoice's tuition intake. */
interface Term {
  readonly startsOn: string;
  readonly endsOn: string;
}

/**
 * The term the payment's tuition belongs to (Decisions 36): every tuition
 * line of the invoice the payment was allocated to must name one and the
 * same intake (fee items by cohort, CMS-FIN-01); its session's first and
 * last days are read from sis in a transaction of their own (D9). Any other
 * shape cannot be pro-rated and is refused.
 */
async function tuitionTerm(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  paymentId: string,
): Promise<Term> {
  const intakes = await refundRead(db, caller, async (tx) => {
    const payment = await tx.execute<{ one: number }>(
      sql`SELECT 1 AS one FROM finance.payments p
           WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${paymentId}::uuid`,
    );
    if (payment.rows.length === 0) throw new RefundError('finance.payment_not_found');
    const result = await tx.execute<{ intake_id: string | null }>(
      sql`SELECT DISTINCT fi.intake_id::text AS intake_id
            FROM finance.payment_allocations a
            JOIN finance.invoice_lines l
              ON l.tenant_id = a.tenant_id AND l.invoice_id = a.invoice_id
             AND l.fee_kind = 'tuition'
            LEFT JOIN finance.fee_items fi
              ON fi.tenant_id = l.fee_tenant_id AND fi.id = l.fee_item_id
           WHERE a.tenant_id = ${tenantId}::uuid AND a.payment_id = ${paymentId}::uuid`,
    );
    return result.rows.map((row) => row.intake_id);
  });
  const intakeId = intakes[0];
  if (intakes.length !== 1 || intakeId === null || intakeId === undefined) {
    throw new RefundError('finance.refund_term_unknown');
  }
  const facts = await readIntakeFacts(db, financeContext(caller), [intakeId]);
  const intake = facts.get(intakeId);
  if (intake === undefined) throw new RefundError('finance.refund_term_unknown');
  return { startsOn: intake.startsOn, endsOn: intake.endsOn };
}

/**
 * Requests a refund of one succeeded payment of the book. The guard refuses
 * a caller without `finance.refund.request`, a refund above the rules or
 * above what is left of the captured amount, and a withdrawal day in the
 * future.
 */
export async function requestRefund(
  db: Database,
  request: FinanceWriteRequest,
  paymentId: string,
  body: RequestRefundRequest,
): Promise<RefundOutcome> {
  const amount = parseMinorUnits(body.amountMinor);
  const term =
    body.reasonCode === 'withdrawal'
      ? await refundRefusalsMapped(() =>
          tuitionTerm(db, request.caller, request.tenantId, paymentId),
        )
      : null;
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.refund' },
    async (tx) => {
      const payment = await tx.execute<{ payer_person_id: string }>(
        sql`SELECT p.payer_person_id::text FROM finance.payments p
             WHERE p.tenant_id = ${request.tenantId}::uuid AND p.id = ${paymentId}::uuid`,
      );
      const payer = payment.rows[0]?.payer_person_id;
      if (payer === undefined) throw new RefundError('finance.payment_not_found');
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO finance.refunds (tenant_id, payment_id, amount_minor, reason_code,
                                         withdrawn_on, term_starts_on, term_ends_on)
            VALUES (${request.tenantId}::uuid, ${paymentId}::uuid, ${amount.toString()}::bigint,
                    ${body.reasonCode}, ${body.withdrawnOn ?? null}::date,
                    ${term?.startsOn ?? null}::date, ${term?.endsOn ?? null}::date)
            RETURNING id::text AS id`,
      );
      const refundId = inserted.rows[0]!.id;
      await auditFinanceWrite(tx, request, {
        action: 'finance.refund.requested',
        targetType: 'finance.refund',
        targetId: refundId,
        reasonCode: body.reasonCode,
        subjectPersonId: payer,
      });
      return { id: refundId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

interface DecisionRow extends Record<string, unknown> {
  status: Refund['status'];
  payer_person_id: string;
}

/**
 * Approves or rejects a requested refund: a second person after a fresh
 * step-up; the guard refuses the requester, the payer and anyone without
 * `finance.refund.approve`, and checks the limits again. An approved refund
 * goes to the provider after the commit.
 */
export async function decideRefund(
  db: Database,
  provider: PaymentProvider,
  request: FinanceWriteRequest,
  refundId: string,
  action: 'approve' | 'reject',
  now: () => Date,
): Promise<RefundOutcome> {
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.refund' },
    async (tx) => {
      const row = (
        await tx.execute<DecisionRow>(
          sql`SELECT f.status, f.payer_person_id::text FROM finance.refunds f
               WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RefundError('finance.refund_not_found');
      if (row.status !== 'requested') throw new RefundError('finance.refund_decided');
      const status = action === 'approve' ? 'approved' : 'rejected';
      await tx.execute(
        sql`UPDATE finance.refunds f SET status = ${status}
             WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
      );
      await auditFinanceWrite(tx, request, {
        action: `finance.refund.${status}`,
        targetType: 'finance.refund',
        targetId: refundId,
        subjectPersonId: row.payer_person_id,
      });
      return { id: refundId, value: undefined };
    },
  );
  if (action === 'approve') {
    await settleWithProvider(db, provider, request, refundId, now);
  }
  return reread(db, request, outcome);
}

/**
 * Asks the provider again about an approved or sent refund (a provider that
 * was down, or a pending refund): the same refund id, so it is never sent
 * twice. The guard refuses the requester and the payer.
 */
export async function sendRefund(
  db: Database,
  provider: PaymentProvider,
  request: FinanceWriteRequest,
  refundId: string,
  now: () => Date,
): Promise<RefundOutcome> {
  const outcome = await refundWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.refund' },
    async (tx) => {
      const row = (
        await tx.execute<{ status: Refund['status']; payer_person_id: string }>(
          sql`SELECT f.status, f.payer_person_id::text FROM finance.refunds f
               WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid
               FOR UPDATE`,
        )
      ).rows[0];
      if (row === undefined) throw new RefundError('finance.refund_not_found');
      // Who may send is decided before any provider call (task 54 commit
      // review): never the requester or the payer, and only a standard
      // grant of finance.refund.approve on the book.
      await tx.execute(
        sql`SELECT finance.require_refund_sender(${request.tenantId}::uuid, ${refundId}::uuid)`,
      );
      if (row.status !== 'approved' && row.status !== 'sent') {
        throw new RefundError('finance.refund_not_sendable');
      }
      await auditFinanceWrite(tx, request, {
        action: 'finance.refund.send_requested',
        targetType: 'finance.refund',
        targetId: refundId,
        subjectPersonId: row.payer_person_id,
      });
      return { id: refundId, value: undefined };
    },
  );
  await settleWithProvider(db, provider, request, refundId, now);
  return reread(db, request, outcome);
}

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
async function settleWithProvider(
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
  const audit = async (action: string): Promise<void> => {
    await auditFinanceWrite(tx, request, {
      action,
      targetType: 'finance.refund',
      targetId: refundId,
      subjectPersonId: facts.payer_person_id,
    });
  };
  if (answer.status === 'pending' || answer.status === 'failed') {
    const status = answer.status === 'pending' ? 'sent' : 'failed';
    await tx.execute(
      sql`UPDATE finance.refunds f
             SET status = ${status},
                 provider_refund_ref = coalesce(f.provider_refund_ref, ${answer.providerRefundRef})
           WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
    );
    await audit(`finance.refund.${status}`);
    return;
  }

  // Succeeded: the refund date is the provider's completion day in the
  // book's zone (the statement shows it); the posting is dated on it while
  // its period is open, else on the processing day (as payments, task 31).
  const refundDate = civilDate(answer.completedAt ?? now, facts.time_zone);
  const effectiveOn = await postingDate(tx, request.tenantId, refundDate, facts.time_zone, now);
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
  // The reverse of the invoice's credits and of the payment's cash (D6):
  // Dr deferred tuition revenue, fee revenue and tax payable / Cr provider
  // clearing; a zero side is left out.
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
  await tx.execute(
    sql`UPDATE finance.refunds f
           SET status = 'succeeded',
               provider_refund_ref = coalesce(f.provider_refund_ref, ${answer.providerRefundRef}),
               refund_date = ${refundDate}::date, journal_entry_id = ${posted.entryId}::uuid
         WHERE f.tenant_id = ${request.tenantId}::uuid AND f.id = ${refundId}::uuid`,
  );
  await audit('finance.refund.succeeded');
}
