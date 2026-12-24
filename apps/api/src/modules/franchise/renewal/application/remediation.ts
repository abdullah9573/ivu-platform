import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type {
  CreateRemediationItemRequest,
  DecideRemediationItemRequest,
  RemediationAssignee,
  SubmitRemediationEvidenceRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { findActiveMembershipId } from '../../../identity/index.js';
import {
  assertCheckedFile,
  auditStep,
  hqContext,
  type OnboardingWrite,
} from '../../onboarding/application/onboarding-common.js';
import {
  execute,
  lockItem,
  lockOpenCase,
  respond,
  written,
  type RenewalOutcome,
} from './renewal-steps.js';

// HQ's remediation steps on a franchise's open renewal case (Milestone 1
// task 50; FMS-10): record an item, submit evidence for it and accept or
// reopen the evidence, as another person than its submitter (four eyes, in
// the database, migrations 20261228900200 and 20261231970100).

/**
 * Who an item is assigned to, from its owner: `hq` for current HQ staff
 * (checked first, so an HQ person who also works at the franchise keeps the
 * item HQ's), `franchise` for current franchise staff; refused
 * otherwise (a core read in its own transaction, D9): the person
 * accountable must be someone who can act and be told. The franchise admin
 * submits evidence only for `franchise` items (owner decision 2026-12-24).
 */
async function assigneeOf(
  db: Database,
  context: TransactionContext,
  tenantId: string,
  personId: string,
): Promise<RemediationAssignee> {
  const found = await withTransactionContext(db, context, async (tx) => {
    if ((await findActiveMembershipId(tx, HQ_TENANT_ID, personId)) !== null) return 'hq';
    if ((await findActiveMembershipId(tx, tenantId, personId)) !== null) return 'franchise';
    return null;
  });
  if (found === null)
    throw new UnprocessableEntityException({ code: 'franchise.remediation_owner_invalid' });
  return found;
}

/** Records a remediation item on the open case: what, who owns it and by when. */
export async function createRemediationItem(
  db: Database,
  write: OnboardingWrite,
  body: CreateRemediationItemRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const assignedTo = await assigneeOf(db, context, tenantId, body.ownerPersonId);
  const outcome = await execute(db, write, context, async (tx) => {
    const open = await lockOpenCase(tx, tenantId);
    const result = await tx.execute<{ id: string }>(
      sql`INSERT INTO franchise.remediation_items (tenant_id, case_id, category, description,
            owner_person_id, assigned_to, due_on, created_by)
          VALUES (${tenantId}::uuid, ${open.id}::uuid, ${body.category}, ${body.description},
                  ${body.ownerPersonId}::uuid, ${assignedTo}, ${body.dueOn}::date,
                  ${caller.personId}::uuid)
          RETURNING id::text`,
    );
    const id = result.rows[0]!.id;
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action: 'franchise.remediation_item.created',
      targetType: 'franchise.remediation_item',
      targetId: id,
      route: write.idempotency.route,
      reasonCode: body.category,
    });
    return written('franchise.remediation_item', id, 201);
  });
  return respond(db, write, outcome);
}

/**
 * Submits evidence for an open item: a checked upload of purpose
 * `franchise.remediation_evidence` by the caller, who submits what it
 * evidences (task 20 asks the same of signed agreements).
 */
export async function submitRemediationEvidence(
  db: Database,
  write: OnboardingWrite,
  itemId: string,
  body: SubmitRemediationEvidenceRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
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
  return respond(db, write, outcome);
}

/**
 * The second person's decision on submitted evidence (step-up): `accepted`
 * closes the item on the latest evidence; `reopened` sends it back. The
 * submitter never accepts their own evidence (four eyes, in the database).
 */
export async function decideRemediationItem(
  db: Database,
  write: OnboardingWrite,
  itemId: string,
  body: DecideRemediationItemRequest,
): Promise<RenewalOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  const outcome = await execute(db, write, context, async (tx) => {
    const item = await lockItem(tx, tenantId, itemId);
    if (item.row_version !== body.rowVersion) {
      throw new ConflictException({ code: 'franchise.version_conflict' });
    }
    if (item.status !== 'evidence_submitted') {
      throw new ConflictException({ code: 'franchise.remediation_transition_invalid' });
    }
    if (body.outcome === 'accepted') {
      await tx.execute(
        sql`UPDATE franchise.remediation_items i
               SET status = 'closed', closed_by = ${caller.personId}::uuid,
                   closed_at = pg_catalog.now(),
                   close_evidence_id = (SELECT e.id FROM franchise.remediation_evidence e
                                         WHERE e.tenant_id = i.tenant_id AND e.item_id = i.id
                                         ORDER BY e.submitted_at DESC, e.id DESC
                                         LIMIT 1),
                   row_version = i.row_version + 1, updated_at = pg_catalog.now()
             WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
      );
    } else {
      await tx.execute(
        sql`UPDATE franchise.remediation_items i
               SET status = 'open', row_version = i.row_version + 1, updated_at = pg_catalog.now()
             WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${itemId}::uuid`,
      );
    }
    await auditStep(tx, {
      tenantId,
      personId: caller.personId,
      action:
        body.outcome === 'accepted'
          ? 'franchise.remediation_item.closed'
          : 'franchise.remediation_item.reopened',
      targetType: 'franchise.remediation_item',
      targetId: itemId,
      route: write.idempotency.route,
      admin: true,
    });
    return written('franchise.remediation_item', itemId);
  });
  return respond(db, write, outcome);
}
