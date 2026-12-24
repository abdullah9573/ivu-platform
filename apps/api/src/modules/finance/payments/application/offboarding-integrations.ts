import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The finance side of offboarding an exited franchise (Milestone 1 task 52;
// SRS TEN-09 "revoke ... keys, integrations"; migration 20261230800300).
// Each call is a finance transaction of its own (D9); the definers check
// the offboarding caller again (core.offboarding_tenants()).

/** How many payments, checkouts and refunds of the franchise are still in progress. */
export async function offboardingOpenPayments(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<number> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ n: string }>(
      sql`SELECT finance.offboarding_open_payments(${tenantId}::uuid)::text AS n`,
    );
    return Number(result.rows[0]?.n ?? '0');
  });
}

/**
 * Disables every active payment provider account of the franchise and its
 * centres (refused while a payment is in progress); returns how many of
 * their accounts are disabled now (the final state, for the evidence).
 */
export async function disableOffboardedAccounts(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<number> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ n: number }>(
      sql`SELECT finance.disable_offboarded_accounts(${tenantId}::uuid) AS n`,
    );
    return result.rows[0]?.n ?? 0;
  });
}

/** One row of the franchise book for its offboarding export: a count, or one invoice. */
export interface OffboardingInvoiceRow {
  readonly recordType: 'invoice';
  readonly recordId: string | null;
  readonly status: string;
  /** The invoice number (per-record rows only). */
  readonly code: string | null;
  readonly date: string | null;
  readonly endDate: string | null;
  readonly count: number;
  /** The person billed (per-record rows only), to count the people in the package. */
  readonly personId: string | null;
}

/**
 * The franchise book's invoices: counts per status, or (`detailed`, only
 * under an approved export with a recorded lawful basis) one row each.
 */
export async function offboardingExportInvoices(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  detailed: boolean,
): Promise<OffboardingInvoiceRow[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      record_id: string | null;
      status: string;
      code: string | null;
      record_date: string | null;
      end_date: string | null;
      n: string;
      person_id: string | null;
    }>(
      sql`SELECT r.record_id::text, r.status, r.code, r.record_date::text, r.end_date::text,
                 r.n::text, r.person_id::text
            FROM finance.offboarding_export_rows(${tenantId}::uuid, ${detailed}) r`,
    );
    return result.rows.map((row) => ({
      recordType: 'invoice' as const,
      recordId: row.record_id,
      status: row.status,
      code: row.code,
      date: row.record_date,
      endDate: row.end_date,
      count: Number(row.n),
      personId: row.person_id,
    }));
  });
}
