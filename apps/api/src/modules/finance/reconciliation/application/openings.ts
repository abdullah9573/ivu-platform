import type { ReconciliationOpening, RequestOpeningRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import { civilDate } from '../../payments/application/webhooks.js';
import { resourceIdOf, type FinanceWriteRequest } from '../../shared/application/finance-access.js';
import { ReconciliationError } from '../domain/reconciliation-error.js';
import {
  auditReconciliation,
  lockReconciliation,
  readAccountFacts,
  reconciliationProblem,
  reconciliationRead,
  reconciliationWrite,
} from './reconciliation-access.js';

// The opening cutoff of a provider account (decision log 2026-12-23;
// Milestone 1 task 32).
//
// Reconciliation of an account starts on a cutoff day that a finance officer
// requests and a second person approves (never the requester): the first
// statement starts on it, and its run lists every payment dated before it
// that no run reconciled as an opening item, settled through the ledger like
// any other item, so nothing before the cutoff is skipped silently. The
// cutoff is a day that has started in the book's zone and never changes.

interface OpeningRow extends Record<string, unknown> {
  id: string;
  provider_account_id: string;
  cutoff_date: string;
  status: ReconciliationOpening['status'];
  requested_by: string;
  decided_by: string | null;
}

async function readOpeningIn(
  tx: ContextTransaction,
  tenantId: string,
  openingId: string,
): Promise<ReconciliationOpening | undefined> {
  const row = (
    await tx.execute<OpeningRow>(
      sql`SELECT o.id::text, o.provider_account_id::text, o.cutoff_date::text, o.status,
                 o.requested_by::text, o.decided_by::text
            FROM finance.reconciliation_openings o
           WHERE o.tenant_id = ${tenantId}::uuid AND o.id = ${openingId}::uuid`,
    )
  ).rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id,
        providerAccountId: row.provider_account_id,
        cutoffDate: row.cutoff_date,
        status: row.status,
        requestedBy: row.requested_by,
        decidedBy: row.decided_by,
      };
}

/** A requested, decided or replayed opening cutoff. */
export interface OpeningOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly opening: ReconciliationOpening;
}

async function rereadOpening(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<OpeningOutcome> {
  const found = await reconciliationRead(db, request.caller, (tx) =>
    readOpeningIn(tx, request.tenantId, resourceIdOf(outcome)),
  );
  if (found === undefined) {
    throw reconciliationProblem(new ReconciliationError('finance.opening_not_found'));
  }
  return { outcome, opening: found };
}

/** Requests the opening cutoff of a provider account of the book. */
export async function requestOpening(
  db: Database,
  request: FinanceWriteRequest,
  providerAccountId: string,
  body: RequestOpeningRequest,
  now: () => Date,
): Promise<OpeningOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.reconciliation_opening' },
    async (tx) => {
      const account = await readAccountFacts(tx, request.tenantId, providerAccountId);
      if (account === undefined) throw new ReconciliationError('finance.opening_not_found');
      await lockReconciliation(tx, providerAccountId);
      if (body.cutoffDate > civilDate(now(), account.timeZone)) {
        throw new ReconciliationError('finance.opening_cutoff_future');
      }
      const id = (
        await tx.execute<{ id: string }>(
          sql`INSERT INTO finance.reconciliation_openings (tenant_id, provider_account_id,
                                                           cutoff_date)
              VALUES (${request.tenantId}::uuid, ${providerAccountId}::uuid,
                      ${body.cutoffDate}::date)
              RETURNING id::text AS id`,
        )
      ).rows[0]!.id;
      await auditReconciliation(tx, request, {
        action: 'finance.reconciliation_opening.requested',
        targetType: 'finance.reconciliation_opening',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  return rereadOpening(db, request, outcome);
}

/** Approves or rejects a requested opening cutoff (a second person, step-up). */
export async function decideOpening(
  db: Database,
  request: FinanceWriteRequest,
  openingId: string,
  action: 'approve' | 'reject',
): Promise<OpeningOutcome> {
  const outcome = await reconciliationWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.reconciliation_opening' },
    async (tx) => {
      const found = await readOpeningIn(tx, request.tenantId, openingId);
      if (found === undefined) throw new ReconciliationError('finance.opening_not_found');
      await lockReconciliation(tx, found.providerAccountId);
      await tx.execute(
        sql`UPDATE finance.reconciliation_openings o
               SET status = ${action === 'approve' ? 'approved' : 'rejected'}
             WHERE o.tenant_id = ${request.tenantId}::uuid AND o.id = ${openingId}::uuid`,
      );
      await auditReconciliation(tx, request, {
        action:
          action === 'approve'
            ? 'finance.reconciliation_opening.approved'
            : 'finance.reconciliation_opening.rejected',
        targetType: 'finance.reconciliation_opening',
        targetId: openingId,
      });
      return { id: openingId, value: undefined };
    },
  );
  return rereadOpening(db, request, outcome);
}
