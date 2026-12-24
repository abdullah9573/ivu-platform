import {
  ConflictException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  SafeguardingAssignmentPage,
  SafeguardingCaseGrant,
  SafeguardingCaseStatus,
  SafeguardingEligibleOfficers,
  SafeguardingPriority,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  encodeIdCursor,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  correlation,
  hqContext,
  hqStep,
  iso,
  reporterIndex,
  type CasePageRequest,
  type SafeguardingCaller,
  type SafeguardingOutcomeOf,
  type SafeguardingWrite,
} from './safeguarding-access.js';
import { mapped } from './safeguarding-errors.js';

// The safeguarding lead's paths: the routing queue, the eligible officers
// and the grant (Milestone 1 task 45; Q-37).

interface AssignmentRow extends Record<string, unknown> {
  tenant_id_out: string;
  ticket_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  created_at_out: Date | string;
  assignees_out: string[] | string;
}

/** Postgres returns a uuid[] as an array or, through some drivers, as its text form. */
function uuidArray(value: string[] | string): string[] {
  if (Array.isArray(value)) return value;
  const inner = value.replace(/^\{|\}$/g, '');
  return inner === '' ? [] : inner.split(',');
}

/** The lead's routing queue: IDs, status and current assignees, never content (audited). */
export async function listLeadCases(
  db: Database,
  caller: SafeguardingCaller,
  page: CasePageRequest,
): Promise<SafeguardingAssignmentPage> {
  return mapped(() =>
    withTransactionContext(db, hqContext(caller), async (tx) => {
      const result = await tx.execute<AssignmentRow>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, ticket_id_out::text AS ticket_id_out,
                   priority_out, status_out, created_at_out, assignees_out::text[] AS assignees_out
              FROM services.lead_safeguarding_cases_v2(${page.limit + 1}::integer,
                                                    ${page.beforeId ?? null}::uuid,
                                                    ${correlation()}::uuid)`,
      );
      const rows = result.rows.slice(0, page.limit);
      const last = rows.at(-1);
      return {
        items: rows.map((row) => ({
          id: row.ticket_id_out,
          tenantId: row.tenant_id_out,
          priority: row.priority_out,
          status: row.status_out,
          createdAt: iso(row.created_at_out),
          assigneePersonIds: uuidArray(row.assignees_out),
        })),
        nextCursor:
          result.rows.length > page.limit && last !== undefined
            ? encodeIdCursor(last.ticket_id_out)
            : null,
      };
    }),
  );
}

/**
 * The officers a lead may give a case to: the current officers but the lead
 * and the assignees, less anyone conflicted (the subject, the reporter),
 * left out silently by the database. The reporter is matched by each
 * candidate's reporter HMAC, computed here; the list never says why someone
 * is missing.
 */
export async function listEligibleOfficers(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: SafeguardingCaller,
  caseId: string,
): Promise<SafeguardingEligibleOfficers> {
  const context = hqContext(caller);
  const candidates = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ person_id: string }>(
        sql`SELECT c::text AS person_id FROM services.case_officer_candidates_v2(${caseId}::uuid) c`,
      );
      return result.rows.map((row) => row.person_id);
    }),
  );
  const indexes = await Promise.all(candidates.map((id) => reporterIndex(keyStore, id)));
  // One key version for every candidate: mixed versions (a rotation under
  // way) could list the reporter, so the read fails closed instead.
  const keyVersion = indexes[0]?.keyVersion ?? 1;
  if (indexes.some((index) => index.keyVersion !== keyVersion)) {
    throw new ServiceUnavailableException({ code: 'services.retry_later' });
  }
  const eligible = await mapped(() =>
    withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ person_id: string }>(
        sql`SELECT e::text AS person_id
              FROM services.eligible_case_officers_v2(
                     ${caseId}::uuid, ${sql.param(candidates)}::uuid[],
                     ${sql.param(indexes.map((index) => index.hmac))}::bytea[],
                     ${keyVersion}::integer, ${correlation()}::uuid) e`,
      );
      return result.rows.map((row) => row.person_id);
    }),
  );
  return { caseId, personIds: eligible };
}

/**
 * A lead reassigns a case or adds an eligible officer (never themself). Any
 * ineligible assignee gets one refusal (422 `services.assignee_invalid`),
 * which is audited in a transaction of its own, since the grant's rolls back.
 */
export async function grantCase(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: SafeguardingWrite,
  caseId: string,
  grant: { readonly personId: string; readonly mode: 'reassign' | 'add' },
): Promise<SafeguardingOutcomeOf<SafeguardingCaseGrant>> {
  const context = hqContext(write.caller);
  // The assignee's reporter HMAC: a case never goes to the person who reported it.
  const assignee = await reporterIndex(keyStore, grant.personId);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await hqStep(
      db,
      context,
      write,
      { statusCode: 201, resourceType: 'services.case_access' },
      async (tx) => {
        const result = await tx.execute<{ access_id: string }>(
          sql`SELECT services.grant_safeguarding_case_v2(
                       ${caseId}::uuid, ${grant.personId}::uuid, ${grant.mode},
                       ${assignee.hmac}::bytea, ${assignee.keyVersion}::integer,
                       ${correlation()}::uuid)::text AS access_id`,
        );
        return result.rows[0]!.access_id;
      },
    );
  } catch (error) {
    if (
      error instanceof UnprocessableEntityException &&
      (error.getResponse() as { code?: unknown }).code === 'services.assignee_invalid'
    ) {
      await withTransactionContext(db, context, (tx) =>
        tx.execute(
          sql`SELECT services.record_refused_assignment_v2(${caseId}::uuid, ${correlation()}::uuid)`,
        ),
      );
    }
    throw error;
  }
  const accessId = outcome.replayed ? outcome.result.resourceId : outcome.value;
  if (accessId === null) throw new ConflictException({ code: 'services.retry' });
  return { outcome, body: { id: accessId, caseId, personId: grant.personId } };
}
