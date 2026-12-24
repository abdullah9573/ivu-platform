import { UnprocessableEntityException } from '@nestjs/common';
import type { CreateApplicationRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { auditRoute, isReplay } from '../../shared/application/admissions-common.js';
import {
  auditApplication,
  selfContext,
  systemClock,
  type ApplicantWrite,
  type ApplicationClock,
  type ApplicationOutcome,
} from './application-access.js';
import { mapped } from './application-errors.js';
import { assertGateAllows, assertIntakeOpen, publishedEntry } from './application-market.js';
import { respond } from './own-applications.js';

/**
 * Starts a draft from a published catalog entry (POST /v1/me/applications).
 * The entry must be published, its intake open and the gate must allow the
 * sale; the database copies the intake and program from the entry again.
 */
export async function createApplication(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  body: CreateApplicationRequest,
  now: ApplicationClock = systemClock,
): Promise<ApplicationOutcome> {
  const { caller } = write;
  const context = selfContext(caller);
  const replay = await isReplay(db, context, HQ_TENANT_ID, caller.personId, write.idempotency);
  // A replay is answered from its key below, without a second gate check.
  if (!replay) {
    const entry = await publishedEntry(db, context, body.catalogEntryId);
    if (entry === undefined) {
      throw new UnprocessableEntityException({ code: 'admissions.catalog_entry_not_open' });
    }
    await assertIntakeOpen(db, context, entry.intakeId, now());
    await assertGateAllows(db, caller, entry);
  }
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        const inserted = await tx.execute<{ id: string }>(
          sql`INSERT INTO admissions.applications (person_id, catalog_entry_id)
              VALUES (${caller.personId}::uuid, ${body.catalogEntryId}::uuid)
              RETURNING id::text`,
        );
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new Error('admissions.insert_result_invalid');
        await auditApplication(tx, {
          tenantId: HQ_TENANT_ID,
          personId: caller.personId,
          action: 'admissions.application.created',
          applicationId: id,
          route: auditRoute(write.idempotency),
        });
        return {
          result: { statusCode: 201, resourceType: 'admissions.application', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'admissions' },
    ),
  );
  return respond(db, keyStore, caller, outcome);
}
