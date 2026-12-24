import type { EndAccommodationRequest, RecordAccommodationRequest } from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  personKeyId,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  structureContext,
  type StructureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { courseProblem } from '../../course-registration/application/course-registration.js';

// Ending and correcting an accommodation (Milestone 1 task 67c; SRS
// CMS-SIS-01, NFR-06; owner decision 2026-12-24; migration 20261231900200).
// The specialist who holds the accommodation's case (by the case) or the HQ
// registrar (by the student) ends it with a reason code, or corrects it: a
// new row that replaces the old one, which ends as `replaced`. The definers
// check the caller and the match again; both steps run at most once per
// Idempotency-Key. A correction's details are encrypted under a new row key
// before the database sees them (D15).

/** Which accommodation, reached by the case (specialist) or by the student (registrar). */
export type AccommodationTarget =
  | { readonly accommodationId: string; readonly ticketId: string; readonly studentId?: never }
  | { readonly accommodationId: string; readonly studentId: string; readonly ticketId?: never };

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw courseProblem(error);
  }
}

/** Ends an accommodation now, with a reason code (200 with its id). */
export async function endAccommodation(
  db: Database,
  request: StructureWriteRequest,
  target: AccommodationTarget,
  body: EndAccommodationRequest,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      structureContext(request.caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT sis.end_accommodation(${target.accommodationId}::uuid,
                                           ${target.studentId ?? null}::uuid,
                                           ${target.ticketId ?? null}::uuid, ${body.reasonCode},
                                           ${getCorrelationId() ?? null}::uuid)`,
        );
        return {
          result: {
            statusCode: 200,
            resourceType: 'sis.accommodation',
            resourceId: target.accommodationId,
          },
          value: target.accommodationId,
        };
      },
      { keySchema: 'sis' },
    ),
  );
}

/** Corrects an accommodation: returns the new row's id (201). */
export async function replaceAccommodation(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: StructureWriteRequest,
  target: AccommodationTarget,
  body: RecordAccommodationRequest,
): Promise<{ readonly outcome: IdempotentOutcome<string>; readonly id: string }> {
  // As a recorded one: the key is made before the transaction; a refused or
  // replayed request leaves an unused key, which holds nothing.
  const dekId = await keyStore.createDataKey();
  const details =
    body.details === undefined
      ? null
      : Buffer.from(
          (await keyStore.encrypt(personKeyId(dekId), Buffer.from(body.details, 'utf8'))).bytes,
        );
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      structureContext(request.caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT sis.replace_accommodation(${target.accommodationId}::uuid,
                                               ${target.studentId ?? null}::uuid,
                                               ${target.ticketId ?? null}::uuid,
                                               ${body.accommodationType}, ${dekId}::uuid,
                                               ${details}, ${body.validTo ?? null}::timestamptz,
                                               ${getCorrelationId() ?? null}::uuid)::text AS id`,
        );
        const id = result.rows[0]?.id;
        if (id === undefined) throw new NotFoundException();
        return {
          result: { statusCode: 201, resourceType: 'sis.accommodation', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'sis' },
    ),
  );
  const id = outcome.result.resourceId;
  if (id === null) throw new NotFoundException();
  return { outcome, id };
}
