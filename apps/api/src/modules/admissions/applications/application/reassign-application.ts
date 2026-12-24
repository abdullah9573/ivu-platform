import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ReassignApplicationRequest, StaffApplicationSummary } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { checkEnrollmentGate } from '../../../compliance/index.js';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import { auditRoute, isReplay } from '../../shared/application/admissions-common.js';
import {
  auditApplication,
  staffContext,
  type ApplicationStaffCaller,
} from './application-access.js';
import { mapped } from './application-errors.js';
import { applicationRow, toStaffSummary } from './application-rows.js';
import { linkApplicant } from './applicant-links.js';

/** What an HQ reassignment needs from the request, all from the server side. */
export interface ReassignWrite {
  readonly caller: ApplicationStaffCaller;
  readonly idempotency: IdempotencyRequest;
}

/** The new handling tenant passes the gate for the program in the application's market. */
async function assertReassignable(
  db: Database,
  context: TransactionContext,
  caller: ApplicationStaffCaller,
  applicationId: string,
  body: ReassignApplicationRequest,
): Promise<void> {
  const facts = await withTransactionContext(db, context, async (tx) => {
    const row = await applicationRow(tx, applicationId);
    if (row === undefined || row.status === 'draft') throw new NotFoundException();
    const entry = await tx.execute<{
      country_code: string;
      delivery_mode: 'online' | 'support_centre' | 'hybrid';
    }>(
      sql`SELECT e.country_code, e.delivery_mode FROM admissions.catalog_entries e
           WHERE e.id = ${row.catalog_entry_id}::uuid`,
    );
    return { row, entry: entry.rows[0] };
  });
  if (facts.entry === undefined) throw new NotFoundException();
  const decision = await checkEnrollmentGate(
    db,
    { context, actor: { type: 'person', id: caller.personId } },
    catalogGateRequest({
      tenantId: body.toTenantId,
      programVersionId: facts.row.program_version_id,
      countryCode: facts.entry.country_code,
      deliveryMode: facts.entry.delivery_mode,
    }),
  );
  if (!decision.allowed) {
    throw new ConflictException({ code: 'admissions.reassign_target_refused' });
  }
}

/** Moves the application in the database and audits the old and the new handler. */
async function moveApplication(
  tx: ContextTransaction,
  write: ReassignWrite,
  applicationId: string,
  body: ReassignApplicationRequest,
): Promise<void> {
  const moved = await tx.execute<{ from_tenant_id: string }>(
    sql`SELECT admissions.reassign_application(${applicationId}::uuid,
          ${body.toTenantId}::uuid, ${body.reasonCode},
          ${getCorrelationId() ?? null}::uuid)::text AS from_tenant_id`,
  );
  const event = {
    tenantId: HQ_TENANT_ID,
    personId: write.caller.personId,
    applicationId,
    route: auditRoute(write.idempotency),
    reasonCode: body.reasonCode,
  };
  // Which franchise handled it before and after (history that
  // matters, AGENTS.md section 4): one event names each, IDs only.
  const fromTenantId = moved.rows[0]?.from_tenant_id;
  if (fromTenantId !== undefined) {
    await auditApplication(tx, {
      ...event,
      action: 'admissions.application.reassigned_from',
      targetTenantId: fromTenantId,
    });
  }
  await auditApplication(tx, {
    ...event,
    action: 'admissions.application.reassigned',
    targetTenantId: body.toTenantId,
  });
}

/**
 * HQ moves an open application to another handling tenant (data model 2.6;
 * OPS-02): the new tenant must pass the enrollment gate for the program in
 * the application's market, then admissions.reassign_application() checks
 * the caller's HQ permission again, moves it and writes the timeline row;
 * the person links follow in a core transaction.
 */
export async function reassignApplication(
  db: Database,
  write: ReassignWrite,
  applicationId: string,
  body: ReassignApplicationRequest,
): Promise<{
  readonly outcome: IdempotentOutcome<string>;
  readonly application: StaffApplicationSummary;
}> {
  const { caller } = write;
  const context = staffContext(caller, HQ_TENANT_ID, true);
  // A replay is answered from its key, without a second gate check.
  const replay = await isReplay(db, context, HQ_TENANT_ID, caller.personId, write.idempotency);
  if (!replay) await assertReassignable(db, context, caller, applicationId, body);
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await moveApplication(tx, write, applicationId, body);
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.application',
            resourceId: applicationId,
          },
          value: applicationId,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  await linkApplicant(db, context, applicationId);
  const after = await withTransactionContext(db, context, (tx) =>
    applicationRow(tx, applicationId),
  );
  if (after === undefined) throw new NotFoundException();
  return { outcome, application: toStaffSummary(after) };
}
