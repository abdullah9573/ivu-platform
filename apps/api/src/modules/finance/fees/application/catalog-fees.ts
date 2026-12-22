import type { CatalogFee } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// The public catalog's prices (Milestone 1 task 22; CMS-ADM-01, CMS-FIN-01,
// DM-2): finance's module interface for admissions. The prices come from
// finance.catalog_fee_items(), a definer owned by fn_finance_catalog
// (migration 20261222130400): the student-facing items of the approved fee
// version in force, the tenant's own when it has one for the program,
// otherwise HQ's default. Read in a transaction of its own (D9).

/** What the catalog asks prices for: a tenant's entry of a program on a day. */
export interface CatalogFeeQuery {
  readonly tenantId: string;
  /** The curriculum program (fee schedules are per program, not per version). */
  readonly programId: string;
  readonly intakeId: string;
  /** The civil day the prices are in force on (`YYYY-MM-DD`). */
  readonly on: string;
}

/** The student-facing prices in force for a catalog entry, in kind and code order. */
export function readCatalogFees(
  db: Database,
  context: TransactionContext,
  query: CatalogFeeQuery,
): Promise<CatalogFee[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      kind: CatalogFee['kind'];
      code: string;
      description: string;
      amount_minor: string;
      currency: string;
    }>(
      sql`SELECT f.kind, f.code, f.description, f.amount_minor::text, f.currency
            FROM finance.catalog_fee_items(${query.tenantId}::uuid, ${query.programId}::uuid,
                                           ${query.intakeId}::uuid, ${query.on}::date) f`,
    );
    return result.rows.map((row) => ({
      kind: row.kind,
      code: row.code,
      description: row.description,
      amountMinor: row.amount_minor,
      currency: row.currency,
    }));
  });
}
