import { NotFoundException } from '@nestjs/common';
import type {
  DuplicateLinkRelease,
  DuplicatePersonEvent,
  DuplicatePersonFlag,
  DuplicatePersonFlagDetail,
  DuplicatePersonFlagPage,
  DuplicatePersonStatus,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { leadProblem } from '../../leads/application/lead-errors.js';
import type { LeadCaller } from '../../leads/application/lead-access.js';

// Duplicate-person detection and the HQ review queue (Milestone 1 task 25;
// SRS "global student identity"; database design D3, D9, D14, D23;
// migration 20261223180200; decision log 2026-12-23).
//
// After a submission the applicant's own session asks the database to flag
// every person whose identity HMAC matches theirs
// (admissions.flag_duplicate_persons(); it returns nothing, so the
// applicant learns nothing). The flags sit on the HQ tenant and hold IDs
// only. HQ admissions officers (`admissions.duplicate_person.review`,
// checked by the policy guard on the HQ object and again in the database)
// list them and decide through admissions.decide_duplicate_person(): keep
// separate, or link with a second officer's approval; a decision is
// reversed only by a new record (reopen). Franchises never read the queue.

/** A step an HQ officer takes on a flag. */
export type DuplicatePersonAction =
  'keep_separate' | 'propose_link' | 'approve_link' | 'reject_link' | 'reopen';

/**
 * Flags to HQ every person whose identity HMAC matches the signed-in
 * applicant's (an admissions-only transaction in the applicant's own
 * scope, D9). Answers nothing; safe to repeat.
 */
export async function flagDuplicatePersons(
  db: Database,
  personId: string,
  applicationId: string,
): Promise<void> {
  await withTransactionContext(db, { tenantIds: [], personId, scopeAll: false }, (tx) =>
    tx.execute(
      sql`SELECT admissions.flag_duplicate_persons(${applicationId}::uuid,
                                                   ${getCorrelationId() ?? null}::uuid)`,
    ),
  );
}

/** The transaction context of an HQ queue route: the HQ tenant only. */
export function hqContext(caller: LeadCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: [HQ_TENANT_ID], personId: caller.personId, scopeAll: false };
}

interface FlagRow extends Record<string, unknown> {
  id: string;
  person_id: string;
  other_person_id: string;
  application_id: string;
  status: DuplicatePersonStatus;
  proposed_by: string | null;
  proposed_at: Date | string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  row_version: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface EventRow extends Record<string, unknown> {
  from_status: DuplicatePersonStatus | null;
  to_status: DuplicatePersonStatus;
  actor_type: 'system' | 'person';
  actor_id: string | null;
  created_at: Date | string;
}

const FLAG_SELECT = sql`
  SELECT f.id::text AS id, f.person_id::text AS person_id,
         f.other_person_id::text AS other_person_id, f.application_id::text AS application_id,
         f.status, f.proposed_by::text AS proposed_by, f.proposed_at,
         f.decided_by::text AS decided_by, f.decided_at, f.row_version, f.created_at, f.updated_at
    FROM admissions.duplicate_person_flags f`;

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function toFlag(row: FlagRow): DuplicatePersonFlag {
  return {
    id: row.id,
    personId: row.person_id,
    otherPersonId: row.other_person_id,
    applicationId: row.application_id,
    status: row.status,
    proposedBy: row.proposed_by,
    proposedAt: isoOrNull(row.proposed_at),
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at),
    rowVersion: Number(row.row_version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toEvent(row: EventRow): DuplicatePersonEvent {
  return {
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actorType: row.actor_type,
    actorId: row.actor_id,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/**
 * An officer never sees, or decides, a flag about themself (conflict of
 * interest; commit review of PR #100): such a flag answers 404 to them.
 */
function notAboutCaller(callerId: string) {
  return sql`f.person_id <> ${callerId}::uuid AND f.other_person_id <> ${callerId}::uuid`;
}

/** The open release request of a flag, if any (task 28c). */
async function openReleaseIn(
  tx: ContextTransaction,
  flagId: string,
): Promise<DuplicateLinkRelease | null> {
  const result = await tx.execute<{
    id: string;
    action: 'reopen' | 'keep_separate';
    requested_by: string;
    requested_at: string;
  }>(
    sql`SELECT r.id::text, r.action, r.requested_by::text, r.requested_at
          FROM admissions.duplicate_link_releases r
         WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.flag_id = ${flagId}::uuid
           AND r.status = 'requested'`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    action: row.action,
    requestedBy: row.requested_by,
    requestedAt: new Date(row.requested_at).toISOString(),
  };
}

/** One flag with its timeline and open release, as the caller may see it (404 otherwise). */
export async function readFlagIn(
  tx: ContextTransaction,
  callerId: string,
  flagId: string,
): Promise<DuplicatePersonFlagDetail> {
  const result = await tx.execute<FlagRow>(
    sql`${FLAG_SELECT} WHERE f.tenant_id = ${HQ_TENANT_ID}::uuid AND f.id = ${flagId}::uuid
                          AND ${notAboutCaller(callerId)}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  const events = await tx.execute<EventRow>(
    sql`SELECT e.from_status, e.to_status, e.actor_type, e.actor_id::text AS actor_id,
               e.created_at
          FROM admissions.duplicate_person_events e
         WHERE e.tenant_id = ${HQ_TENANT_ID}::uuid AND e.flag_id = ${flagId}::uuid
         ORDER BY e.created_at, e.id
         LIMIT 1000`,
  );
  return {
    ...toFlag(row),
    events: events.rows.map(toEvent),
    linkRelease: await openReleaseIn(tx, flagId),
  };
}

/** The HQ queue, newest first, in keyset pages (D19). */
export async function listDuplicatePersons(
  db: Database,
  caller: LeadCaller,
  query: {
    readonly limit: number;
    readonly beforeId?: string;
    readonly status?: DuplicatePersonStatus;
  },
): Promise<DuplicatePersonFlagPage> {
  return withTransactionContext(db, hqContext(caller), async (tx) => {
    const result = await tx.execute<FlagRow>(
      sql`${FLAG_SELECT}
           WHERE f.tenant_id = ${HQ_TENANT_ID}::uuid AND ${notAboutCaller(caller.personId)}
             ${query.status === undefined ? sql`` : sql`AND f.status = ${query.status}`}
             ${query.beforeId === undefined ? sql`` : sql`AND f.id < ${query.beforeId}::uuid`}
           ORDER BY f.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map(toFlag),
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

/** One flag with its timeline, in HQ scope. */
export async function readDuplicatePerson(
  db: Database,
  caller: LeadCaller,
  flagId: string,
): Promise<DuplicatePersonFlagDetail> {
  return withTransactionContext(db, hqContext(caller), (tx) =>
    readFlagIn(tx, caller.personId, flagId),
  );
}

/** A step taken or replayed, and the flag re-read in HQ scope. */
export interface DuplicatePersonOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly flag: DuplicatePersonFlagDetail;
}

/** An HQ officer's step on one flag (the database checks the permission again). */
export async function decideDuplicatePerson(
  db: Database,
  request: {
    readonly caller: LeadCaller;
    readonly idempotency: IdempotencyRequest;
    readonly flagId: string;
    readonly action: DuplicatePersonAction;
    readonly rowVersion: number;
  },
): Promise<DuplicatePersonOutcome> {
  const { caller, flagId, action, rowVersion } = request;
  const context = hqContext(caller);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT admissions.decide_duplicate_person(${flagId}::uuid, ${action},
                                                        ${rowVersion}::integer,
                                                        ${getCorrelationId() ?? null}::uuid)`,
        );
        return {
          result: {
            statusCode: 200,
            resourceType: 'admissions.duplicate_person_flag',
            resourceId: flagId,
          },
          value: flagId,
        };
      },
      { keySchema: 'admissions' },
    );
  } catch (error) {
    throw leadProblem(error);
  }
  const flag = await withTransactionContext(db, context, (tx) =>
    readFlagIn(tx, caller.personId, flagId),
  );
  return { outcome, flag };
}
