import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Offboarding, OffboardingEvidence } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  hqContext,
  iso,
  type OffboardingCaller,
  type OffboardingOutcome,
  type OffboardingWrite,
} from './offboarding-access.js';

// The offboarding checklist row and its evidence (Milestone 1 task 52).

/** One `core.tenant_offboardings` row. */
export interface OffboardingRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  status: 'open' | 'submitted' | 'closed';
  opened_by: string;
  opened_at: Date | string;
  identities_checked_by: string | null;
  identities_checked_at: Date | string | null;
  domains_revoked_by: string | null;
  domains_revoked_at: Date | string | null;
  integrations_disabled_by: string | null;
  integrations_disabled_at: Date | string | null;
  local_copies_deleted_by: string | null;
  local_copies_deleted_at: Date | string | null;
  export_id: string | null;
  submitted_by: string | null;
  submitted_at: Date | string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  row_version: number;
}

/** The franchise's checklist row, if any. */
export async function offboardingRow(
  tx: ContextTransaction,
  tenantId: string,
): Promise<OffboardingRow | undefined> {
  const result = await tx.execute<OffboardingRow>(
    sql`SELECT o.tenant_id::text, o.id::text, o.status, o.opened_by::text, o.opened_at,
               o.identities_checked_by::text, o.identities_checked_at,
               o.domains_revoked_by::text, o.domains_revoked_at,
               o.integrations_disabled_by::text, o.integrations_disabled_at,
               o.local_copies_deleted_by::text, o.local_copies_deleted_at, o.export_id::text,
               o.submitted_by::text, o.submitted_at, o.reviewed_by::text, o.reviewed_at,
               o.row_version
          FROM core.tenant_offboardings o
         WHERE o.tenant_id = ${tenantId}::uuid`,
  );
  return result.rows[0];
}

async function evidenceOf(
  tx: ContextTransaction,
  tenantId: string,
  offboardingId: string,
): Promise<OffboardingEvidence[]> {
  const result = await tx.execute<{
    id: string;
    step: OffboardingEvidence['step'];
    category: string;
    disposition: OffboardingEvidence['disposition'];
    item_count: number | null;
    basis_code: string | null;
    recorded_by: string;
    recorded_at: Date | string;
  }>(
    sql`SELECT e.id::text, e.step, e.category, e.disposition, e.item_count, e.basis_code,
               e.recorded_by::text, e.recorded_at
          FROM core.tenant_offboarding_evidence e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.offboarding_id = ${offboardingId}::uuid
         ORDER BY e.id
         LIMIT 1000`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    step: row.step,
    category: row.category,
    disposition: row.disposition,
    itemCount: row.item_count,
    basisCode: row.basis_code,
    recordedBy: row.recorded_by,
    recordedAt: iso(row.recorded_at)!,
  }));
}

/** The franchise's offboarding checklist with its evidence, or 404. */
export async function readOffboarding(
  db: Database,
  caller: OffboardingCaller,
  tenantId: string,
): Promise<Offboarding> {
  return withTransactionContext(db, hqContext(caller, tenantId), async (tx) => {
    const row = await offboardingRow(tx, tenantId);
    if (row === undefined) throw new NotFoundException();
    return {
      tenantId: row.tenant_id,
      id: row.id,
      status: row.status,
      openedBy: row.opened_by,
      openedAt: iso(row.opened_at)!,
      identitiesCheckedBy: row.identities_checked_by,
      identitiesCheckedAt: iso(row.identities_checked_at),
      domainsRevokedBy: row.domains_revoked_by,
      domainsRevokedAt: iso(row.domains_revoked_at),
      integrationsDisabledBy: row.integrations_disabled_by,
      integrationsDisabledAt: iso(row.integrations_disabled_at),
      localCopiesDeletedBy: row.local_copies_deleted_by,
      localCopiesDeletedAt: iso(row.local_copies_deleted_at),
      exportId: row.export_id,
      submittedBy: row.submitted_by,
      submittedAt: iso(row.submitted_at),
      reviewedBy: row.reviewed_by,
      reviewedAt: iso(row.reviewed_at),
      rowVersion: row.row_version,
      evidence: await evidenceOf(tx, tenantId, row.id),
    };
  });
}

/** A write's outcome with the checklist as it now stands. */
export async function withChecklist(
  db: Database,
  write: OffboardingWrite,
  outcome: IdempotentOutcome<string>,
): Promise<OffboardingOutcome<Offboarding>> {
  return { outcome, body: await readOffboarding(db, write.caller, write.tenantId) };
}

/** The franchise's open checklist, or a conflict. */
export async function openRow(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<OffboardingRow> {
  const row = await withTransactionContext(db, context, (tx) => offboardingRow(tx, tenantId));
  if (row === undefined) throw new ConflictException({ code: 'core.offboarding_missing' });
  return row;
}

/** One evidence row to record with a step. */
export interface EvidenceInput {
  readonly category: string;
  readonly disposition: OffboardingEvidence['disposition'];
  readonly itemCount: number | null;
  readonly basisCode?: string;
}

/** Records a step's evidence rows (append-only). */
export async function insertEvidence(
  tx: ContextTransaction,
  write: OffboardingWrite,
  offboardingId: string,
  step: OffboardingEvidence['step'],
  rows: readonly EvidenceInput[],
): Promise<void> {
  for (const row of rows) {
    await tx.execute(
      sql`INSERT INTO core.tenant_offboarding_evidence (tenant_id, offboarding_id, step, category,
                                                         disposition, item_count, basis_code,
                                                         recorded_by)
          VALUES (${write.tenantId}::uuid, ${offboardingId}::uuid, ${step}, ${row.category},
                  ${row.disposition}, ${row.itemCount}, ${row.basisCode ?? null},
                  ${write.caller.personId}::uuid)`,
    );
  }
}
