import type { CurrentSafeguardingDesignation } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import {
  correlation,
  hqContext,
  hqStep,
  iso,
  type SafeguardingCaller,
  type SafeguardingOutcomeOf,
  type SafeguardingWrite,
} from './safeguarding-access.js';
import { mapped } from './safeguarding-errors.js';

// The designated safeguarding officer and alternate (Milestone 1 task 45;
// Q-37).

interface DesignationRow extends Record<string, unknown> {
  id_out: string;
  officer_person_id_out: string;
  alternate_person_id_out: string;
  designated_by_out: string;
  created_at_out: Date | string;
}

async function currentDesignation(tx: ContextTransaction): Promise<CurrentSafeguardingDesignation> {
  const result = await tx.execute<DesignationRow>(
    sql`SELECT id_out::text AS id_out, officer_person_id_out::text AS officer_person_id_out,
               alternate_person_id_out::text AS alternate_person_id_out,
               designated_by_out::text AS designated_by_out, created_at_out
          FROM services.current_safeguarding_designation()`,
  );
  const row = result.rows[0];
  return {
    designation:
      row === undefined
        ? null
        : {
            id: row.id_out,
            officerPersonId: row.officer_person_id_out,
            alternatePersonId: row.alternate_person_id_out,
            designatedBy: row.designated_by_out,
            createdAt: iso(row.created_at_out),
          },
  };
}

/** The current designated officer and alternate. */
export async function readDesignation(
  db: Database,
  caller: SafeguardingCaller,
): Promise<CurrentSafeguardingDesignation> {
  return mapped(() => withTransactionContext(db, hqContext(caller), currentDesignation));
}

/** A lead names the designated officer and the alternate (Q-37). */
export async function designateOfficers(
  db: Database,
  write: SafeguardingWrite,
  designation: { readonly officerPersonId: string; readonly alternatePersonId: string },
): Promise<SafeguardingOutcomeOf<CurrentSafeguardingDesignation>> {
  const context = hqContext(write.caller);
  const outcome = await hqStep(
    db,
    context,
    write,
    { statusCode: 201, resourceType: 'services.safeguarding_designation' },
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT services.designate_safeguarding_officers(
                     ${designation.officerPersonId}::uuid, ${designation.alternatePersonId}::uuid,
                     ${correlation()}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
  return {
    outcome,
    body: await mapped(() => withTransactionContext(db, context, currentDesignation)),
  };
}
