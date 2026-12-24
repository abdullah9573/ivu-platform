import { ConflictException } from '@nestjs/common';
import type { Offboarding } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type { Database } from '../../../../platform/index.js';
import {
  auditOffboarding,
  hqContext,
  offboardingWrite,
  storedOrRefused,
  type OffboardingOutcome,
  type OffboardingWrite,
} from './offboarding-access.js';
import { offboardingRow, openRow, withChecklist } from './offboarding-checklist.js';

// Opening, submitting and reviewing the checklist (Milestone 1 task 52;
// TEN-09 "independently reviewed").

/** Opens the offboarding checklist of an exited franchise (one per franchise). */
export async function openOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const outcome = await offboardingWrite(db, write, 201, async (tx) => {
    if ((await offboardingRow(tx, write.tenantId)) !== undefined) {
      throw new ConflictException({ code: 'core.offboarding_exists' });
    }
    const inserted = await tx.execute<{ id: string }>(
      sql`INSERT INTO core.tenant_offboardings (tenant_id, opened_by)
          VALUES (${write.tenantId}::uuid, ${write.caller.personId}::uuid)
          RETURNING id::text`,
    );
    const id = inserted.rows[0]!.id;
    await auditOffboarding(tx, write, { action: 'core.offboarding.opened', targetId: id });
    return id;
  });
  return withChecklist(db, write, outcome);
}

/** Submits the checklist for its independent review once every step is done. */
export async function submitOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.status !== 'open') {
    return withChecklist(
      db,
      write,
      await storedOrRefused(db, write, 200, 'core.offboarding_submitted'),
    );
  }
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET status = 'submitted', submitted_by = ${write.caller.personId}::uuid,
                 submitted_at = pg_catalog.now(), row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, { action: 'core.offboarding.submitted', targetId: row.id });
    return row.id;
  });
  return withChecklist(db, write, outcome);
}

/**
 * The independent review closes the checklist (TEN-09 "independently
 * reviewed"): the reviewer holds `core.offboarding.review` and ran no step,
 * requested no export and approved none (the guard checks it).
 */
export async function reviewOffboarding(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<Offboarding>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  if (row.status === 'closed') {
    return withChecklist(
      db,
      write,
      await storedOrRefused(db, write, 200, 'core.offboarding_closed'),
    );
  }
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET status = 'closed', reviewed_by = ${write.caller.personId}::uuid,
                 reviewed_at = pg_catalog.now(), row_version = o.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, { action: 'core.offboarding.reviewed', targetId: row.id });
    return row.id;
  });
  return withChecklist(db, write, outcome);
}
