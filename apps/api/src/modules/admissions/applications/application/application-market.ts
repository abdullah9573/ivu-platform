import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { checkEnrollmentGate } from '../../../compliance/index.js';
import { readIntakeFacts } from '../../../sis/index.js';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { catalogGateRequest } from '../../catalog/domain/catalog-rules.js';
import { applicantGateCode } from '../domain/application-rules.js';
import { selfContext, type ApplicantCaller } from './application-access.js';

// The catalog entry, the intake and the gate an application depends on
// (Milestone 1 task 24; REG-01, REG-02, HEF-01). Each read runs in a
// transaction of its own (D9).

/** What an application takes from its published catalog entry. */
export interface EntryFacts {
  readonly entryId: string;
  readonly tenantId: string;
  readonly programVersionId: string;
  readonly intakeId: string;
  readonly countryCode: string;
  readonly deliveryMode: 'online' | 'support_centre' | 'hybrid';
}

/** A catalog entry published now, through admissions' public reader (task 22). */
export async function publishedEntry(
  db: Database,
  context: TransactionContext,
  entryId: string,
): Promise<EntryFacts | undefined> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{
      tenant_id: string;
      program_version_id: string;
      intake_id: string;
      country_code: string;
      delivery_mode: EntryFacts['deliveryMode'];
    }>(
      sql`SELECT e.tenant_id::text, e.program_version_id::text, e.intake_id::text,
                 e.country_code, e.delivery_mode
            FROM admissions.published_catalog_entry(${entryId}::uuid) e`,
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : {
          entryId,
          tenantId: row.tenant_id,
          programVersionId: row.program_version_id,
          intakeId: row.intake_id,
          countryCode: row.country_code,
          deliveryMode: row.delivery_mode,
        };
  });
}

/** The current notice version of a market (admissions.current_application_notice()). */
export async function currentNotice(
  tx: ContextTransaction,
  countryCode: string,
): Promise<string | null> {
  const result = await tx.execute<{ id: string | null }>(
    sql`SELECT admissions.current_application_notice(${countryCode})::text AS id`,
  );
  return result.rows[0]?.id ?? null;
}

/** The notice the applicant accepted is no longer the current one: accept it again. */
export function noticeOutdated(): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'admissions.notice_not_valid',
    errors: [{ path: 'privacyNotice', code: 'outdated' }],
  });
}

/** The intake still takes applications (its deadline, sis, D9). */
export async function assertIntakeOpen(
  db: Database,
  context: TransactionContext,
  intakeId: string,
  now: Date,
): Promise<void> {
  const intake = (await readIntakeFacts(db, context, [intakeId])).get(intakeId);
  if (intake === undefined || intake.applicationDeadline.getTime() <= now.getTime()) {
    throw new ConflictException({ code: 'admissions.intake_closed' });
  }
}

/**
 * The enrollment gate for selling this entry's program to the applicant
 * (REG-01, REG-02, HEF-01; no override, OPS-03). A refusal is audited by
 * the gate with its own code; the applicant gets one of three coarse codes.
 */
export async function assertGateAllows(
  db: Database,
  caller: ApplicantCaller,
  entry: EntryFacts,
): Promise<void> {
  const decision = await checkEnrollmentGate(
    db,
    { context: selfContext(caller), actor: { type: 'person', id: caller.personId } },
    catalogGateRequest(entry),
  );
  if (!decision.allowed) {
    throw new ConflictException({ code: applicantGateCode(decision.reasonCode) });
  }
}
