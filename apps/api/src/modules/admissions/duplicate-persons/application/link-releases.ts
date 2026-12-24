import type { DuplicatePersonFlagDetail } from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { leadProblem } from '../../leads/application/lead-errors.js';
import type { LeadCaller } from '../../leads/application/lead-access.js';
import { hqContext, readFlagIn } from './duplicate-persons.js';

// Releasing a `linked` duplicate-person flag takes two HQ admissions
// officers (Milestone 1 task 28c; owner decision 2026-12-24; migration
// 20261231000200): one requests the release (the first approval), a
// second, different one completes it, both with a fresh step-up at the
// route; the completion reopens the flag through task 25's definer in the
// same transaction, which the flag trigger checks; once a link was
// released, keeping the persons separate takes the same two steps
// (standing-authority default pending the owner). The requester may
// withdraw an open request. One Idempotency-Key per step (D13); refusals
// are fixed codes (PG-8).

/** A release step taken or replayed, and the flag re-read in HQ scope. */
export interface LinkReleaseOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly flag: DuplicatePersonFlagDetail;
}

/** What every release step needs from the request, all from the server side. */
export interface LinkReleaseRequest {
  readonly caller: LeadCaller;
  readonly idempotency: IdempotencyRequest;
  readonly flagId: string;
}

async function releaseStep(
  db: Database,
  request: LinkReleaseRequest,
  step: (tx: ContextTransaction, correlationId: string | null) => Promise<void>,
): Promise<LinkReleaseOutcome> {
  const { caller, flagId } = request;
  const context = hqContext(caller);
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      context,
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await step(tx, getCorrelationId() ?? null);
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

/** The first approval: an officer requests the release of the link they read. */
export function requestLinkRelease(
  db: Database,
  request: LinkReleaseRequest & { readonly rowVersion: number },
): Promise<LinkReleaseOutcome> {
  return releaseStep(db, request, async (tx, correlationId) => {
    await tx.execute(
      sql`SELECT admissions.request_link_release(${request.flagId}::uuid,
                                                 ${request.rowVersion}::integer,
                                                 ${correlationId}::uuid)`,
    );
  });
}

/**
 * The completion: a second, different officer completes the release and the
 * flag reopens (or, for a link released before, is kept separate) through
 * task 25's definer, in one transaction.
 */
export function completeLinkRelease(
  db: Database,
  request: LinkReleaseRequest & { readonly releaseId: string },
): Promise<LinkReleaseOutcome> {
  return releaseStep(db, request, async (tx, correlationId) => {
    const completed = await tx.execute<{
      flag_id: string;
      flag_row_version: number;
      action: 'reopen' | 'keep_separate';
    }>(
      sql`SELECT c.flag_id::text, c.flag_row_version, c.action
            FROM admissions.complete_link_release(${request.releaseId}::uuid,
                                                  ${correlationId}::uuid) c`,
    );
    const row = completed.rows[0];
    // The path names the flag: a release of another flag is not found.
    if (row?.flag_id !== request.flagId) throw new NotFoundException();
    await tx.execute(
      sql`SELECT admissions.decide_duplicate_person(${request.flagId}::uuid, ${row.action},
                                                    ${row.flag_row_version}::integer,
                                                    ${correlationId}::uuid)`,
    );
  });
}

/** The requester withdraws their open release request. */
export function withdrawLinkRelease(
  db: Database,
  request: LinkReleaseRequest & { readonly releaseId: string },
): Promise<LinkReleaseOutcome> {
  return releaseStep(db, request, async (tx, correlationId) => {
    const found = await tx.execute<{ flag_id: string }>(
      sql`SELECT r.flag_id::text FROM admissions.duplicate_link_releases r
           WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid AND r.id = ${request.releaseId}::uuid`,
    );
    if (found.rows[0]?.flag_id !== request.flagId) throw new NotFoundException();
    await tx.execute(
      sql`SELECT admissions.withdraw_link_release(${request.releaseId}::uuid,
                                                  ${correlationId}::uuid)`,
    );
  });
}
