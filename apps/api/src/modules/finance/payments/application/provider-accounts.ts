import { sql } from 'drizzle-orm';
import {
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
} from '../../../../platform/index.js';
import { requireCurrency } from '../../ledger/domain/money.js';
import { PaymentError, paymentErrorOf } from '../domain/payment-error.js';

// A book's account at a payment provider (Milestone 1 task 31; FMS-07
// payment configuration; database design D6 "Webhooks"). Opened through
// finance.open_provider_account() (a definer owned by fn_finance_webhooks),
// which also registers the (provider, account reference) globally, so a
// webhook naming it maps to this book only. The secret is never stored:
// only its name in the secret store. For the pilot HQ collects (Q-8), so
// one HQ account exists per provider and currency, and only a caller whose
// scope holds HQ opens one (the database refuses anyone else); the route that lets
// finance staff manage accounts comes with the real provider (Q-7,
// decision log 2026-12-22), and until then fixtures and local tools call
// this function in a person's transaction.

/** A new provider account. */
export interface OpenProviderAccountInput {
  /** The book: a tenant in the caller's scope. */
  readonly tenantId: string;
  /** The provider code (`fake` until Q-7 is decided). */
  readonly provider: string;
  /** The provider's id of the account, as its webhooks name it. */
  readonly accountRef: string;
  readonly currency: string;
  /** The book's IANA time zone: payments are dated in it (D7). */
  readonly timeZone: string;
  /** The NAME of the account's API secret in the secret store, never the secret. */
  readonly configSecretRef: string;
}

const PROVIDER = /^[a-z][a-z0-9-]{1,31}$/;
const ACCOUNT_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SECRET_REF = /^[a-z0-9][a-z0-9/_.-]{0,254}$/;

/**
 * Opens a provider account in the caller's transaction (a signed-in person
 * whose scope holds HQ and the book) and returns its id.
 */
export async function openProviderAccount(
  tx: ContextTransaction,
  input: OpenProviderAccountInput,
): Promise<string> {
  requireCurrency(input.currency);
  if (
    !PROVIDER.test(input.provider) ||
    !ACCOUNT_REF.test(input.accountRef) ||
    !SECRET_REF.test(input.configSecretRef)
  ) {
    throw new PaymentError('finance.request_invalid');
  }
  try {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT finance.open_provider_account(${input.tenantId}::uuid, ${input.provider},
                   ${input.accountRef}, ${input.currency}, ${input.timeZone},
                   ${input.configSecretRef})::text AS id`,
    );
    const id = result.rows[0]!.id;
    // The actor is the person the database recorded from the context.
    const actor = (
      await tx.execute<{ created_by: string }>(
        sql`SELECT a.created_by::text AS created_by FROM finance.provider_accounts a
             WHERE a.tenant_id = ${input.tenantId}::uuid AND a.id = ${id}::uuid`,
      )
    ).rows[0]!.created_by;
    // Who mapped this reference to this book (D12, SEC-07): from now on
    // every verified webhook naming it posts into the book.
    const correlationId = getCorrelationId();
    await writeAuditEvent(tx, {
      tenantId: input.tenantId,
      occurredAt: new Date(),
      category: 'finance',
      action: 'finance.provider_account.opened',
      outcome: 'success',
      severity: 'medium',
      actor: { type: 'person', id: actor },
      target: { type: 'finance.provider_account', id, tenantId: input.tenantId },
      ...(correlationId === undefined ? {} : { correlationId }),
    });
    return id;
  } catch (error) {
    const known = paymentErrorOf(error);
    if (known !== undefined) throw known;
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
      if ((current as { code?: unknown }).code === '23505') {
        throw new PaymentError('finance.provider_account_exists');
      }
      current = current.cause;
    }
    throw error;
  }
}
