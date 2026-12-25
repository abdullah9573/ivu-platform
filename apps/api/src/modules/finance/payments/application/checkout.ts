import { sql } from 'drizzle-orm';
import type { CheckoutSession, CheckoutStart, StartCheckoutRequest } from '@ivu/contracts';
import { readAuthorizationRecognition } from '../../../compliance/index.js';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { formatMinorUnits, parseMinorUnits } from '../../ledger/domain/money.js';
import { PaymentError } from '../domain/payment-error.js';
import type { PaymentProvider } from '../domain/payment-provider.js';
import { paymentRefusalsMapped } from './payment-access.js';

// The student's own hosted checkout (Milestone 1 task 31; CMS-FIN-02;
// HEF-03, milestone Decisions 16; owner decision 2026-12-21). A student has
// no tenant scope on the book that bills them, so every read and write of
// the invoice and the session runs through definers that see only rows
// billed to, or opened by, the calling person (fn_finance_payments).
//
// 1. The award disclosure the student confirmed must be a signed program
//    authorization (compliance, read in its own transaction, D9).
// 2. One idempotent transaction (keys in finance.idempotency_keys under the
//    HQ namespace, the self pattern of data model 2.19.5) opens or returns
//    the session for the caller's issued invoice for the amount the student
//    chose, which must lie between what is still owed on the next due
//    installment and the open balance (both computed in the database).
// 3. After that commit, the provider opens its hosted page, keyed by our
//    session id (so a retry gets the same page), outside any transaction;
//    a second short transaction records it. A replay of the request, or a
//    retry after a provider failure, finishes the same session.
//
// Paying an issued invoice never depends on holds, arrears or today's
// authorization (FINF-07, REG-06): none of them is checked here.

/** The signed-in payer, from the guards. */
export interface Payer {
  readonly personId: string;
}

/** What the checkout routes need. */
export interface CheckoutDeps {
  readonly db: Database;
  readonly provider: PaymentProvider;
}

/** The portal page the provider returns the browser to (task 44 screen). */
export function checkoutReturnPath(sessionId: string): string {
  return `/app/fees/return?session=${sessionId}`;
}

function payerContext(payer: Payer): TransactionContext {
  return { tenantIds: [], personId: payer.personId, scopeAll: false };
}

interface OpenRow extends Record<string, unknown> {
  session_id: string;
  status: string;
  account_ref: string;
  config_secret_ref: string;
  invoice_number: string;
  amount_minor: string;
  currency: string;
  checkout_url: string | null;
}

/** What the student confirmed: the amount they chose and the award text (its authorization and program). */
interface Confirmed {
  readonly amountMinor: bigint;
  readonly disclosureId: string;
  readonly disclosureProgramId: string;
}

async function openSession(
  tx: ContextTransaction,
  provider: string,
  invoiceId: string,
  confirmed: Confirmed,
): Promise<OpenRow> {
  const result = await tx.execute<OpenRow>(
    sql`SELECT o.session_id::text AS session_id, o.status, o.account_ref, o.config_secret_ref,
               o.invoice_number, o.amount_minor::text AS amount_minor, o.currency,
               o.checkout_url
          FROM finance.open_checkout_session(${invoiceId}::uuid,
                 ${confirmed.amountMinor.toString()}::bigint, ${confirmed.disclosureId}::uuid,
                 ${confirmed.disclosureProgramId}::uuid, ${provider}) o`,
  );
  return result.rows[0]!;
}

/**
 * What the student confirmed, checked before any session is opened or
 * reused. The award text must be a signed authorization; the database
 * checks that it covers the invoice's program (owner decision 2026-12-21).
 * When the invoice recorded its award text at issue, it must be that very
 * disclosure (Milestone 2 task 7, HEF-03): asked here, before a live
 * session may be reused, and checked again by the insert trigger
 * finance.match_checkout_award() on every new session.
 */
async function confirmDisclosure(
  db: Database,
  payer: Payer,
  invoiceId: string,
  body: StartCheckoutRequest,
): Promise<Confirmed> {
  const amountMinor = parseMinorUnits(body.amountMinor);
  const disclosure = await readAuthorizationRecognition(db, payerContext(payer), body.disclosureId);
  if (disclosure === undefined) throw new PaymentError('finance.disclosure_unknown');
  const recorded = await withTransactionContext(db, payerContext(payer), async (tx) => {
    const result = await tx.execute<{ disclosure: string | null }>(
      sql`SELECT finance.payer_invoice_award(${invoiceId}::uuid)::text AS disclosure`,
    );
    return result.rows[0]?.disclosure ?? null;
  });
  if (recorded !== null && recorded !== body.disclosureId) {
    throw new PaymentError('finance.disclosure_mismatch');
  }
  return {
    amountMinor,
    disclosureId: body.disclosureId,
    disclosureProgramId: disclosure.programId,
  };
}

/**
 * Opens (or returns) the hosted checkout of the caller's own issued invoice
 * and answers where to send the browser. Throws HttpException with a fixed
 * code: 404 for an invoice that is not the caller's issued invoice, 409 when
 * the amount is outside the bounds or the disclosure does not match, 503 without a provider.
 */
export async function startCheckout(
  deps: CheckoutDeps,
  payer: Payer,
  idempotency: IdempotencyRequest,
  invoiceId: string,
  body: StartCheckoutRequest,
): Promise<{ readonly outcome: IdempotentOutcome<OpenRow>; readonly start: CheckoutStart }> {
  return paymentRefusalsMapped(async () => {
    if (deps.provider.provider === 'none') {
      throw new PaymentError('finance.payments_not_configured');
    }
    const confirmed = await confirmDisclosure(deps.db, payer, invoiceId, body);

    const outcome = await executeIdempotent(
      deps.db,
      payerContext(payer),
      { ...idempotency, tenantId: HQ_TENANT_ID, principalId: payer.personId },
      async (tx) => {
        const row = await openSession(tx, deps.provider.provider, invoiceId, confirmed);
        return {
          result: {
            statusCode: 201,
            resourceType: 'finance.checkout_session',
            resourceId: row.session_id,
          },
          value: row,
        };
      },
      { keySchema: 'finance' },
    );
    let row: OpenRow;
    if (outcome.replayed) {
      const resumed = await resumeReplayed(
        deps,
        payer,
        invoiceId,
        confirmed,
        outcome.result.resourceId,
      );
      if ('start' in resumed) return { outcome, start: resumed.start };
      row = resumed.row;
    } else {
      row = outcome.value;
    }
    if (row.status === 'open' && row.checkout_url !== null) {
      return { outcome, start: { sessionId: row.session_id, checkoutUrl: row.checkout_url } };
    }
    return { outcome, start: await openAtProvider(deps, payer, row) };
  });
}

/**
 * A replayed request: the stored session, finished if the provider step
 * never completed. Answers either the page to send the browser to or the
 * session row still to open at the provider.
 */
async function resumeReplayed(
  deps: CheckoutDeps,
  payer: Payer,
  invoiceId: string,
  confirmed: Confirmed,
  sessionId: string | null,
): Promise<{ readonly start: CheckoutStart } | { readonly row: OpenRow }> {
  if (sessionId === null) throw new PaymentError('finance.checkout_not_found');
  const current = await readPayerSession(deps.db, payer, sessionId);
  if (current === undefined) throw new PaymentError('finance.checkout_not_found');
  // Any session the provider opened answers the stored result; the
  // portal then reads where it stands (posted, expired, ...).
  if (current.checkout_url !== null) {
    return { start: { sessionId, checkoutUrl: current.checkout_url } };
  }
  if (current.status !== 'creating') throw new PaymentError('finance.checkout_closed');
  const row = await withTransactionContext(deps.db, payerContext(payer), (tx) =>
    openSession(tx, deps.provider.provider, invoiceId, confirmed),
  );
  if (row.session_id !== sessionId) throw new PaymentError('finance.checkout_state_changed');
  return { row };
}

/** Opens the provider's page for a `creating` session and records it. */
async function openAtProvider(
  deps: CheckoutDeps,
  payer: Payer,
  row: OpenRow,
): Promise<CheckoutStart> {
  let opened;
  try {
    opened = await deps.provider.createCheckoutSession({
      sessionId: row.session_id,
      accountRef: row.account_ref,
      configSecretRef: row.config_secret_ref,
      invoiceNumber: row.invoice_number,
      amountMinor: parseMinorUnits(row.amount_minor),
      currency: row.currency,
      returnPath: checkoutReturnPath(row.session_id),
    });
  } catch (error) {
    if (error instanceof PaymentError) throw error;
    // The session stays `creating`; a retry finishes it (same session id).
    throw new PaymentError('finance.payment_provider_unavailable');
  }
  await withTransactionContext(deps.db, payerContext(payer), (tx) =>
    tx.execute(
      sql`SELECT finance.record_checkout_opened(${row.session_id}::uuid,
                   ${opened.providerSessionRef}, ${opened.checkoutUrl},
                   ${opened.expiresAt === null ? null : opened.expiresAt.toISOString()}::timestamptz)`,
    ),
  );
  return { sessionId: row.session_id, checkoutUrl: opened.checkoutUrl };
}

interface SessionRow extends Record<string, unknown> {
  session_id: string;
  status: string;
  invoice_id: string;
  invoice_number: string;
  amount_minor: string;
  currency: string;
  checkout_url: string | null;
  receipt_number: string | null;
  posted_at: string | null;
  open_minor: string | null;
}

function readPayerSession(
  db: Database,
  payer: Payer,
  sessionId: string,
): Promise<SessionRow | undefined> {
  return withTransactionContext(db, payerContext(payer), async (tx) => {
    const result = await tx.execute<SessionRow>(
      sql`SELECT s.session_id::text AS session_id, s.status, s.invoice_id::text AS invoice_id,
                 s.invoice_number, s.amount_minor::text AS amount_minor, s.currency,
                 s.checkout_url, s.receipt_number,
                 to_char(s.posted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS posted_at,
                 s.open_minor::text AS open_minor
            FROM finance.payer_checkout_session(${sessionId}::uuid) s`,
    );
    return result.rows[0];
  });
}

const STATUS: Readonly<Record<string, CheckoutSession['status']>> = {
  creating: 'open',
  open: 'open',
  completed: 'posted',
  expired: 'expired',
  failed: 'failed',
};

/**
 * The caller's own checkout as they see it on return from the provider: 404
 * for any session that is not theirs. `posted` only after the verified
 * webhook posted the payment.
 */
export function readCheckoutSession(
  db: Database,
  payer: Payer,
  sessionId: string,
): Promise<CheckoutSession> {
  return paymentRefusalsMapped(async () => {
    const row = await readPayerSession(db, payer, sessionId);
    if (row === undefined) throw new PaymentError('finance.checkout_not_found');
    const posted = row.status === 'completed' && row.receipt_number !== null;
    return {
      sessionId: row.session_id,
      status: row.status === 'completed' && !posted ? 'processing' : STATUS[row.status]!,
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      amountMinor: formatMinorUnits(parseMinorUnits(row.amount_minor)),
      currency: row.currency,
      receiptNumber: posted ? row.receipt_number : null,
      postedAt: posted ? row.posted_at : null,
      balanceMinor:
        posted && row.open_minor !== null
          ? formatMinorUnits(parseMinorUnits(row.open_minor))
          : null,
    };
  });
}
