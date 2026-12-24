import { ConflictException, NotFoundException } from '@nestjs/common';
import type { FranchiseRenewal, SubmitRemediationEvidenceRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  assertCheckedFile,
  auditStep,
  isUuid,
  type OnboardingCaller,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';
import { readRenewalView } from './renewal-reads.js';
import { execute, lockItem, written, type RenewalOutcome } from './renewal-steps.js';

// The franchise's own side of its renewal (Milestone 1 task 50, FMS-10
// "track remediation and renewal"; owner decision 2026-12-24, role catalog
// approval m1-owner-role-additions). The franchise admin reads its own
// franchise's renewal case (`franchise.agreement.read`) and submits
// evidence for the open items HQ assigned to the franchise
// (`franchise.remediation_evidence.submit`); HQ still accepts or reopens
// the evidence, as another person (four eyes), and decides the renewal.
// Every read and write runs in the caller's scope narrowed to the franchise
// in the path (TEN-01), and the database checks both codes again
// (migrations 20261231800000 and 20261231800100): another franchise's case,
// an HQ-assigned item or a closed item is never written.

/**
 * The caller's scope narrowed to their franchise, or 404 when the path names
 * HQ or a tenant outside it (an object outside the scope is not found).
 */
export function franchiseRenewalContext(
  caller: OnboardingCaller,
  tenantId: string,
): TransactionContext {
  if (!isUuid(tenantId) || tenantId === HQ_TENANT_ID || !caller.tenantIds.includes(tenantId)) {
    throw new NotFoundException();
  }
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/** The franchise's own renewal: its current version, latest case and reminders. */
export async function readOwnRenewal(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<FranchiseRenewal> {
  return readRenewalView(db, franchiseRenewalContext(caller, tenantId), tenantId);
}

/**
 * Submits evidence for an open item assigned to the franchise: a checked
 * upload of purpose `franchise.remediation_evidence` by the caller in the
 * franchise, then the item moves to `evidence_submitted` for HQ to decide.
 * An item the franchise may not write answers 404 (its row lock sees none).
 */
export async function submitOwnRemediationEvidence(
  db: Database,
  write: OnboardingWrite,
  itemId: string,
  body: SubmitRemediationEvidenceRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = franchiseRenewalContext(caller, tenantId);
  await assertCheckedFile(db, context, tenantId, body.fileId, 'franchise.remediation_evidence');
  const outcome = await execute(db, write, context, async (tx) => {
    const item = await lockItem(tx, tenantId, itemId);
    if (item.row_version !== body.rowVersion) {
      throw new ConflictException({ code: 'franchise.version_conflict' });
    }
    const result = await tx.execute<{ id: string }>(
      sql`INSERT INTO franchise.remediation_evidence (tenant_id, item_id, file_id, submitted_by)
          VALUES (${tenantId}::uuid, ${itemId}::uuid, ${body.fileId}::uuid,
                  ${caller.personId}::uuid)
          RETURNING id::text`,
    );
    await tx.execute(
      sql`UPDATE franchise.remediation_items i
             SET status = 'evidence_submitted', row_version = i.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
    );
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.remediation_evidence.submitted',
      targetType: 'franchise.remediation_item',
      targetId: itemId,
      route: write.idempotency.route,
    });
    return written('franchise.remediation_evidence', result.rows[0]!.id, 201);
  });
  return { outcome, renewal: await readRenewalView(db, context, tenantId) };
}
