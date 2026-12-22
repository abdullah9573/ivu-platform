import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import { openLedgerAccount } from '../../ledger/application/ledger-writes.js';
import { LedgerError } from '../../ledger/domain/ledger-error.js';
import { financeContext, type FinanceCaller } from '../../shared/application/finance-access.js';

// The ledger accounts an invoice or a credit note posts to (Milestone 1
// task 18; database design D6 "per-student receivables", "deferred tuition
// revenue"; data model 2.11). Per book and currency:
//
// - `ar.student:<person id>`  asset, debit: what one student owes (D6).
// - `deferred_tuition_revenue` liability, credit: tuition invoiced and not
//   yet earned; a later recognition schedule moves it to revenue (D6).
// - `fee_revenue`             income, credit: other fees (application,
//   service), earned when invoiced.
// - `tax_payable`             liability, credit: tax collected for the
//   authority, never revenue (decision log 2026-12-17).
//
// Accounts are opened on first use, each in a transaction of its own
// before the posting one, so two first invoices racing for one account
// cannot fail each other's posting (the loser sees `account_exists` and
// reads the winner's account).

/** The accounts of one posting, by role. */
export interface BillingAccounts {
  readonly receivable: string;
  readonly deferredTuition: string;
  readonly feeRevenue: string;
  readonly taxPayable: string;
}

interface AccountSpec {
  readonly code: string;
  readonly name: string;
  readonly type: 'asset' | 'liability' | 'income';
  readonly normalSide: 'debit' | 'credit';
  readonly holder?: { readonly type: 'student'; readonly id: string };
}

function specs(studentPersonId: string): Record<keyof BillingAccounts, AccountSpec> {
  return {
    receivable: {
      code: `ar.student:${studentPersonId}`,
      name: 'Student receivable',
      type: 'asset',
      normalSide: 'debit',
      holder: { type: 'student', id: studentPersonId },
    },
    deferredTuition: {
      code: 'deferred_tuition_revenue',
      name: 'Deferred tuition revenue',
      type: 'liability',
      normalSide: 'credit',
    },
    feeRevenue: { code: 'fee_revenue', name: 'Fee revenue', type: 'income', normalSide: 'credit' },
    taxPayable: {
      code: 'tax_payable',
      name: 'Tax payable',
      type: 'liability',
      normalSide: 'credit',
    },
  };
}

async function findAccount(
  tx: ContextTransaction,
  tenantId: string,
  code: string,
  currency: string,
): Promise<string | undefined> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT a.id::text FROM finance.ledger_accounts a
         WHERE a.tenant_id = ${tenantId}::uuid AND a.code = ${code} AND a.currency = ${currency}`,
  );
  return result.rows[0]?.id;
}

/**
 * Opens any of the four accounts that the book does not have yet, each in
 * its own transaction (before the posting transaction).
 */
export async function ensureBillingAccounts(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  studentPersonId: string,
  currency: string,
): Promise<void> {
  for (const spec of Object.values(specs(studentPersonId))) {
    await withTransactionContext(db, financeContext(caller), async (tx) => {
      if ((await findAccount(tx, tenantId, spec.code, currency)) !== undefined) return;
      try {
        await openLedgerAccount(tx, {
          tenantId,
          code: spec.code,
          name: spec.name,
          type: spec.type,
          currency,
          normalSide: spec.normalSide,
          ...(spec.holder === undefined ? {} : { holder: spec.holder }),
        });
      } catch (error) {
        // Another first invoice opened it meanwhile: use theirs.
        if (!(error instanceof LedgerError && error.code === 'finance.account_exists')) {
          throw error;
        }
      }
    }).catch((error: unknown) => {
      if (error instanceof LedgerError && error.code === 'finance.account_exists') return;
      throw error;
    });
  }
}

/** The four accounts inside the posting transaction; all must exist by now. */
export async function billingAccounts(
  tx: ContextTransaction,
  tenantId: string,
  studentPersonId: string,
  currency: string,
): Promise<BillingAccounts> {
  const all = specs(studentPersonId);
  const ids: Partial<Record<keyof BillingAccounts, string>> = {};
  for (const [role, spec] of Object.entries(all) as [keyof BillingAccounts, AccountSpec][]) {
    const id = await findAccount(tx, tenantId, spec.code, currency);
    if (id === undefined) throw new LedgerError('finance.account_not_found');
    ids[role] = id;
  }
  return ids as BillingAccounts;
}
