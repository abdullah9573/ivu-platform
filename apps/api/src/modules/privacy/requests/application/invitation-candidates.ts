import { NotFoundException } from '@nestjs/common';
import type { InvitationCandidateList, ResolveInvitationCandidateRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  privacyProblem,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';
import type { PrivacyWrite } from './requests.js';

// The invitations an erasure could not match safely by address (Milestone 1
// task 46, commit review of PR #91). When the person's address was
// unverified or held by another living person too, core recorded the IDs
// of the unaccepted invitations with that address before clearing its hash
// (core.privacy_erasure_candidates). The privacy officer reviews each: it
// was the subject's (`scrubbed`: hash replaced, a pending one revoked) or
// not (`not_subject`: left as it is). The plan's `invitations` step is
// confirmed only once none is open. Core work runs in core-only
// transactions (D9) through fn_core_identity definers, with core's own
// idempotency keys.

interface CandidateRow extends Record<string, unknown> {
  tenant_id: string;
  invitation_id: string;
  status: 'open' | 'scrubbed' | 'not_subject';
  resolved_by: string | null;
  resolved_at: Date | string | null;
  created_at: Date | string;
}

/** The recorded invitations of one erasure request, IDs and status only. */
export async function listInvitationCandidates(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<InvitationCandidateList> {
  try {
    return await withTransactionContext(db, staffContext(caller), async (tx) => {
      const result = await tx.execute<CandidateRow>(
        sql`SELECT c.tenant_id::text AS tenant_id, c.invitation_id::text AS invitation_id,
                   c.status, c.resolved_by::text AS resolved_by, c.resolved_at, c.created_at
              FROM core.privacy_erasure_candidate_list(${requestId}::uuid) c`,
      );
      return {
        items: result.rows.map((row) => ({
          tenantId: row.tenant_id,
          invitationId: row.invitation_id,
          status: row.status,
          resolvedBy: row.resolved_by,
          resolvedAt: isoOrNull(row.resolved_at),
          createdAt: iso(row.created_at),
        })),
      };
    });
  } catch (error) {
    throw privacyProblem(error);
  }
}

/** How many recorded invitations of the request are still open. */
export async function openInvitationCandidates(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<number> {
  const list = await listInvitationCandidates(db, caller, requestId);
  return list.items.filter((item) => item.status === 'open').length;
}

/** The officer resolves one recorded invitation; audited by core. */
export async function resolveInvitationCandidate(
  db: Database,
  request: PrivacyWrite & {
    readonly requestId: string;
    readonly tenantId: string;
    readonly invitationId: string;
    readonly body: ResolveInvitationCandidateRequest;
  },
): Promise<{
  readonly outcome: IdempotentOutcome<string>;
  readonly list: InvitationCandidateList;
}> {
  const { caller, requestId, tenantId, invitationId, body } = request;
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      db,
      staffContext(caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT core.resolve_privacy_erasure_candidate(${requestId}::uuid, ${tenantId}::uuid,
                                                            ${invitationId}::uuid, ${body.resolution})`,
        );
        return {
          result: { statusCode: 200, resourceType: 'core.invitation', resourceId: invitationId },
          value: invitationId,
        };
      },
      { keySchema: 'core' },
    );
  } catch (error) {
    throw privacyProblem(error);
  }
  const list = await listInvitationCandidates(db, caller, requestId);
  if (!list.items.some((item) => item.invitationId === invitationId)) throw new NotFoundException();
  return { outcome, list };
}
