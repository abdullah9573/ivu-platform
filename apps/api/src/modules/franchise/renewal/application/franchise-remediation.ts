import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  FranchiseRenewal,
  OwnFranchiseRenewal,
  OwnRemediationItem,
  RemediationItem,
  SubmitRemediationEvidenceRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { isCurrentMember } from '../../../identity/index.js';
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
// (migrations 20270113000000 and 20270113000100): another franchise's case,
// an HQ-assigned item or a closed item is never written. The franchise's
// view shows no HQ staff person id (owner decision 2026-12-25 on PR #140):
// on an item assigned to the franchise, the owner and the evidence
// submitters only when they are current members of the franchise (staff,
// contractor or owner); on an HQ
// item none; and never who created, closed, opened or decided.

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

/** The ids among `personIds` that are current members of the franchise (identity's own read, D9). */
async function franchiseStaff(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personIds: readonly string[],
): Promise<ReadonlySet<string>> {
  return withTransactionContext(db, context, async (tx) => {
    const staff = new Set<string>();
    for (const personId of new Set(personIds)) {
      if (await isCurrentMember(tx, tenantId, personId)) staff.add(personId);
    }
    return staff;
  });
}

/**
 * An item as the franchise sees it: an id only on an item assigned to the
 * franchise and only for current members of the franchise. An HQ item shows none,
 * even when its HQ owner also works at the franchise (assignment checks HQ
 * first; security review), so no HQ role is ever tied to a person here.
 */
function ownItem(item: RemediationItem, staff: ReadonlySet<string>): OwnRemediationItem {
  const shown = (personId: string): string | null =>
    item.assignedTo === 'franchise' && staff.has(personId) ? personId : null;
  return {
    ...item,
    ownerPersonId: shown(item.ownerPersonId),
    createdBy: null,
    closedBy: null,
    evidence: item.evidence.map((entry) => ({ ...entry, submittedBy: shown(entry.submittedBy) })),
  };
}

/** The renewal without HQ staff person ids, for the franchise (owner decision 2026-12-25). */
async function ownView(
  db: Database,
  context: TransactionContext,
  renewal: FranchiseRenewal,
): Promise<OwnFranchiseRenewal> {
  if (renewal.case === null) return { ...renewal, case: null };
  const items = renewal.case.items;
  const people = items.flatMap((item) => [
    item.ownerPersonId,
    ...item.evidence.map((entry) => entry.submittedBy),
  ]);
  const staff = await franchiseStaff(db, context, renewal.tenantId, people);
  return {
    ...renewal,
    case: {
      ...renewal.case,
      openedBy: null,
      decidedBy: null,
      items: items.map((item) => ownItem(item, staff)),
    },
  };
}

/** The franchise's own renewal: its current version, latest case and reminders, no HQ staff ids. */
export async function readOwnRenewal(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<OwnFranchiseRenewal> {
  const context = franchiseRenewalContext(caller, tenantId);
  return ownView(db, context, await readRenewalView(db, context, tenantId));
}

/** A franchise write's outcome and its own view of the renewal after it. */
export interface OwnRenewalOutcome {
  readonly outcome: RenewalOutcome['outcome'];
  readonly renewal: OwnFranchiseRenewal;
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
): Promise<OwnRenewalOutcome> {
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
  return {
    outcome,
    renewal: await ownView(db, context, await readRenewalView(db, context, tenantId)),
  };
}
