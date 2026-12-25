import type { FranchiseRenewal } from '@ivu/contracts';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  isUuid,
  mapped,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';
import { CASE_COLUMNS, readFranchiseRenewal, type CaseRow } from './renewal-reads.js';

// The shared parts of the renewal write steps (Milestone 1 task 50): one
// idempotent transaction per step on the franchise's own key table (D13),
// the step's resource, and HQ's view of the renewal after the step.

/** A write's outcome and the renewal as it now stands. */
export interface RenewalOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly renewal: FranchiseRenewal;
}

/** The idempotent result of a step: the resource it wrote. */
export function written(resourceType: string, id: string, statusCode = 200) {
  return { result: { statusCode, resourceType, resourceId: id }, value: id };
}

/** The step's outcome with HQ's view of the renewal after it. */
export async function respond(
  db: Database,
  write: OnboardingWrite,
  outcome: IdempotentOutcome<string>,
): Promise<RenewalOutcome> {
  return { outcome, renewal: await readFranchiseRenewal(db, write.caller, write.tenantId) };
}

/** Runs one step at most once per key, in the franchise's key table. */
export function execute(
  db: Database,
  write: OnboardingWrite,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<ReturnType<typeof written>>,
  uniqueCode?: string,
): Promise<IdempotentOutcome<string>> {
  return mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId: write.tenantId, principalId: write.caller.personId },
        work,
        { keySchema: 'franchise' },
      ),
    uniqueCode,
  );
}

/** Locks the franchise's open case, or refuses. */
export async function lockOpenCase(tx: ContextTransaction, tenantId: string): Promise<CaseRow> {
  const result = await tx.execute<CaseRow>(
    sql`SELECT ${CASE_COLUMNS} FROM franchise.renewal_cases c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.status = 'open'
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new ConflictException({ code: 'franchise.renewal_case_missing' });
  return row;
}

/** Locks an item for its row version check, or 404. */
export async function lockItem(
  tx: ContextTransaction,
  tenantId: string,
  itemId: string,
): Promise<{ status: string; row_version: number }> {
  if (!isUuid(itemId)) throw new NotFoundException();
  const result = await tx.execute<{ status: string; row_version: number }>(
    sql`SELECT i.status, i.row_version FROM franchise.remediation_items i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}
