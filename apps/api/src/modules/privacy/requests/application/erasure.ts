import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ErasureTarget } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  auditPrivacy,
  auditRoute,
  privacyProblem,
  privacyWrite,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';
import {
  ERASURE_RETENTION_CATEGORIES,
  RequestRuleError,
  planErasure,
  type RetentionRuleFacts,
} from '../domain/request-rules.js';
import { leadKeysPending, shredConvertedLeads } from '../../../admissions/index.js';
import { destroyTicketKeysForErasure } from '../../../services/index.js';
import { destroyAccommodationKeys } from '../../../sis/index.js';
import { requestRow } from '../infrastructure/request-store.js';
import { openInvitationCandidates } from './invitation-candidates.js';
import { readAfter, stepRequest, type PrivacyWrite, type RequestOutcome } from './requests.js';

// Erasure (Milestone 1 task 46; SRS SEC-08 "deletion request with lawful
// retention exception"; database design D14 crypto-shredding).
//
// 1. Plan (privacy officer): one task per place that holds the person's
//    data; every place is erased except those a retention rule keeps (the
//    kept task names its rule and legal basis). Refused under a legal hold.
// 2. Approve (a second privacy officer, never the planner, the requester
//    or the subject; refused under a legal hold).
// 3. Execute, right after the approval and again on resume (each step is
//    safe to repeat): the identity record in a core-only transaction
//    (core.erase_person_identity(), allowed only by privacy for this
//    approved request without a hold), the blind indexes and keys of leads
//    converted from the person (admissions, task 24), then the own keys of
//    the person's accommodations (sis, task 67c), the own keys of the
//    person's helpdesk tickets (services, task 67c follow-ups) and the
//    person's data key are
//    destroyed in the key store while the privacy holds lock is held, and
//    each task is marked done with who and when. The identity-provider
//    account is a manual step an officer confirms. The request completes
//    when no task is pending: `erased_with_exceptions` when a task was kept.

const ROUTE_EXECUTE = '/v1/privacy-requests/:requestId/approve-erasure';

/**
 * The current rule of each category the plan reads, default and country
 * rows alike (D14, TEN-06): a category with a country row too is refused by
 * the plan until the subject's country can be resolved, never silently
 * given the default.
 */
async function currentRules(tx: ContextTransaction): Promise<RetentionRuleFacts[]> {
  const result = await tx.execute<{
    id: string;
    data_category: string;
    legal_basis: string;
    keep_for_months: number | null;
  }>(
    sql`SELECT DISTINCT ON (r.data_category, r.country_code)
               r.id::text AS id, r.data_category, r.legal_basis, r.keep_for_months
          FROM privacy.retention_rules r
         WHERE r.data_category = ANY (${`{${ERASURE_RETENTION_CATEGORIES.join(',')}}`}::text[])
           AND r.status = 'published'
           AND r.valid_from <= current_date
         ORDER BY r.data_category, r.country_code, r.version_no DESC`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    dataCategory: row.data_category,
    legalBasis: row.legal_basis,
    keepForMonths: row.keep_for_months === null ? null : Number(row.keep_for_months),
  }));
}

async function personOnHold(tx: ContextTransaction, personId: string): Promise<boolean> {
  const result = await tx.execute<{ held: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM privacy.legal_holds h
                        WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid AND h.scope_type = 'person'
                          AND h.scope_id = ${personId}::uuid AND h.released_at IS NULL) AS held`,
  );
  return result.rows[0]?.held === true;
}

/**
 * Whether the person still holds a staff membership that is not ended
 * (owner decision 2026-12-23: offboard first; open invoices do not block,
 * financial records are kept under their retention rule). Read in a
 * core-only transaction (D9) in the officer's scope, which holds every
 * tenant below HQ; core.erase_person_identity() checks it again as the wall.
 */
async function subjectHasMemberships(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<boolean> {
  const context = staffContext(caller);
  const subject = await withTransactionContext(db, context, async (tx) => {
    return (await requestRow(tx, requestId)).subject_person_id;
  });
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ held: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM core.memberships m
                          WHERE m.person_id = ${subject}::uuid AND m.status <> 'ended'
                            AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())) AS held`,
    );
    return result.rows[0]?.held === true;
  });
}

async function refuseWhileMember(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<void> {
  if (await subjectHasMemberships(db, caller, requestId)) {
    throw new ConflictException({ code: 'privacy.subject_has_memberships' });
  }
}

/** The privacy officer plans the erasure: what is erased and what a retention rule keeps. */
export async function planRequestErasure(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  await refuseWhileMember(db, caller, requestId);
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_erasure.planned',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      if (row.kind !== 'erase' || row.status !== 'in_progress') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      if (await personOnHold(tx, row.subject_person_id)) {
        throw new ConflictException({ code: 'privacy.legal_hold_active' });
      }
      let tasks;
      try {
        tasks = planErasure(await currentRules(tx));
      } catch (error) {
        if (error instanceof RequestRuleError) throw new ConflictException({ code: error.code });
        throw error;
      }
      for (const task of tasks) {
        await tx.execute(
          sql`INSERT INTO privacy.dsr_tasks (tenant_id, request_id, target, action, retention_rule_id,
                                             exemption_code, manual)
              VALUES (${HQ_TENANT_ID}::uuid, ${requestId}::uuid, ${task.target}, ${task.action},
                      ${task.retentionRuleId}::uuid, ${task.exemptionCode}, ${task.manual})`,
        );
      }
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET status = 'awaiting_approval'
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_erasure.planned',
        reasonCode: tasks.some((task) => task.action === 'keep')
          ? 'with_retention_exceptions'
          : 'full_erasure',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: row.subject_person_id,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  return readAfter(db, caller, outcome);
}

/**
 * The second privacy officer approves the erasure (never the planner, the
 * requester or the subject; never under a legal hold), and the erasure runs.
 */
export async function approveRequestErasure(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  await refuseWhileMember(db, caller, requestId);
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_erasure.approved',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      if (row.kind !== 'erase' || row.status !== 'awaiting_approval') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET status = 'approved'
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_erasure.approved',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: row.subject_person_id,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  await executeAfter(db, keyStore, caller, requestId, outcome.replayed);
  return readAfter(db, caller, outcome);
}

/**
 * Runs the automatic steps after an approval or resume. A replay of the
 * same Idempotency-Key (the client lost the answer) runs them again only
 * while the request is still approved; otherwise it answers the stored
 * result (AGENTS.md section 4, retries are safe).
 */
async function executeAfter(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: PrivacyCaller,
  requestId: string,
  replayed: boolean,
): Promise<void> {
  if (replayed) {
    const status = await withTransactionContext(db, staffContext(caller), async (tx) => {
      return (await requestRow(tx, requestId)).status;
    });
    if (status !== 'approved') return;
  }
  await executeErasure(db, keyStore, caller, requestId);
}

/**
 * Runs the pending steps of an approved erasure again (after a failure or a
 * released hold). The resume itself is recorded once per Idempotency-Key;
 * every step is safe to repeat.
 */
export async function resumeErasure(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_erasure.resumed',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId);
      if (row.kind !== 'erase' || row.status !== 'approved') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_erasure.resumed',
        targetType: 'privacy.dsr_request',
        targetId: requestId,
        subjectPersonId: row.subject_person_id,
        route: auditRoute(request.idempotency),
      });
      return requestId;
    },
  );
  await executeAfter(db, keyStore, caller, requestId, outcome.replayed);
  return readAfter(db, caller, outcome);
}

async function markTaskDone(
  tx: ContextTransaction,
  caller: PrivacyCaller,
  requestId: string,
  subjectPersonId: string,
  target: ErasureTarget,
  route: string,
): Promise<void> {
  const updated = await tx.execute<{ target: string }>(
    sql`UPDATE privacy.dsr_tasks SET status = 'done'
         WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND request_id = ${requestId}::uuid
           AND target = ${target} AND status = 'pending'
     RETURNING target`,
  );
  if (updated.rows.length === 1) {
    await auditPrivacy(tx, {
      actorId: caller.personId,
      action: 'privacy.dsr_erasure.task_done',
      reasonCode: target,
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      subjectPersonId,
      route,
    });
  }
}

/** Completes the request when no task is pending; returns whether it is complete. */
async function completeIfDone(
  tx: ContextTransaction,
  caller: PrivacyCaller,
  requestId: string,
  subjectPersonId: string,
  route: string,
  leadKeysOutstanding: boolean,
): Promise<void> {
  // A lead converted from the person whose key the admissions worker has not
  // destroyed yet keeps the request open (D14; commit security review of
  // task 24): the next resume completes it.
  if (leadKeysOutstanding) return;
  const pending = await tx.execute<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM privacy.dsr_tasks t
         WHERE t.tenant_id = ${HQ_TENANT_ID}::uuid AND t.request_id = ${requestId}::uuid
           AND t.status = 'pending'`,
  );
  if (pending.rows[0]?.n !== '0') return;
  await tx.execute(
    sql`UPDATE privacy.dsr_requests SET status = 'completed'
         WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid
           AND status = 'approved'`,
  );
  await auditPrivacy(tx, {
    actorId: caller.personId,
    action: 'privacy.dsr_erasure.completed',
    targetType: 'privacy.dsr_request',
    targetId: requestId,
    subjectPersonId,
    route,
  });
}

/**
 * The automatic steps of an approved erasure, each safe to repeat: identity
 * record, then key, then completion when nothing is pending.
 */
export async function executeErasure(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: PrivacyCaller,
  requestId: string,
): Promise<void> {
  const context = staffContext(caller);
  try {
    const state = await withTransactionContext(db, context, async (tx) => {
      const row = await requestRow(tx, requestId);
      const tasks = await tx.execute<{ target: ErasureTarget; status: string }>(
        sql`SELECT t.target, t.status FROM privacy.dsr_tasks t
             WHERE t.tenant_id = ${HQ_TENANT_ID}::uuid AND t.request_id = ${requestId}::uuid`,
      );
      return {
        kind: row.kind,
        status: row.status,
        subject: row.subject_person_id,
        held: await personOnHold(tx, row.subject_person_id),
        pending: new Set(
          tasks.rows.filter((task) => task.status === 'pending').map((task) => task.target),
        ),
      };
    });
    if (state.kind !== 'erase' || state.status !== 'approved') {
      throw new ConflictException({ code: 'privacy.request_status_invalid' });
    }
    // A hold placed after the approval stops every remaining automatic step
    // (core and the key step check it again under the holds lock).
    if (state.held && (state.pending.has('core_identity') || state.pending.has('key_store'))) {
      throw new ConflictException({ code: 'privacy.legal_hold_active' });
    }
    if (!state.pending.has('core_identity') && !state.pending.has('key_store')) {
      const outstanding = await leadKeysPending(db, context, state.subject);
      await withTransactionContext(db, context, (tx) =>
        completeIfDone(tx, caller, requestId, state.subject, ROUTE_EXECUTE, outstanding),
      );
      return;
    }
    // The identity record, in a core-only transaction (D9). Core asks privacy
    // whether this approved request still allows it (no hold) and returns the
    // key id, also when the record was erased before.
    const erased = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ dek_id: string | null; address_matched: boolean | null }>(
        sql`SELECT e.erased_dek_id::text AS dek_id, e.address_matched
              FROM core.erase_person_identity(${state.subject}::uuid, ${requestId}::uuid) e`,
      );
      return result.rows[0];
    });
    const dekId = erased?.dek_id ?? null;
    // The blind indexes of leads converted from the person go with the
    // identity record's keyed hashes (D14), in an admissions-only
    // transaction (D9) that asks privacy again whether this approved erasure
    // allows it; each lead's own key is then destroyed by the admissions
    // worker task (Milestone 1 task 24).
    if (state.pending.has('core_identity')) {
      await shredConvertedLeads(db, context, {
        personId: state.subject,
        requestId,
      });
    }
    await withTransactionContext(db, context, async (tx) => {
      if (state.pending.has('core_identity')) {
        await markTaskDone(tx, caller, requestId, state.subject, 'core_identity', ROUTE_EXECUTE);
      }
      // Core matched the invitations to the address itself (its erasure
      // record keeps the answer, so a resume reads the same): that step is
      // done too. Otherwise the officer reviews the recorded invitations.
      if (erased?.address_matched === true && state.pending.has('invitations')) {
        await markTaskDone(tx, caller, requestId, state.subject, 'invitations', ROUTE_EXECUTE);
      }
    });
    if (state.pending.has('key_store')) {
      if (dekId === null) throw new NotFoundException();
      // Each accommodation has its own key, which the person's key does not
      // cover (task 67c, D15): sis destroys them first, one per transaction,
      // asking privacy again (under the holds lock) whether this approved
      // erasure allows it. A failure keeps the key step pending.
      await destroyAccommodationKeys(db, keyStore, context, {
        personId: state.subject,
        requestId,
      });
      // Then the keys of the person's own helpdesk tickets (services, task
      // 67c follow-ups; never safeguarding cases): after the accommodations,
      // so an accessibility case's accommodation no longer keeps it. An open
      // ticket or a hold keeps the key step pending.
      await destroyTicketKeysForErasure(db, keyStore, context, {
        personId: state.subject,
        requestId,
      });
      // The key goes last, under the privacy holds lock (advisory key 24) so
      // a hold placed meanwhile either stops it or waits; the task guard
      // checks the hold again in the same transaction.
      await withTransactionContext(db, context, async (tx) => {
        await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(738685, 24)`);
        if (await personOnHold(tx, state.subject)) {
          throw new ConflictException({ code: 'privacy.legal_hold_active' });
        }
        await keyStore.destroyDataKey(dekId);
        await markTaskDone(tx, caller, requestId, state.subject, 'key_store', ROUTE_EXECUTE);
      });
    }
    const outstanding = await leadKeysPending(db, context, state.subject);
    await withTransactionContext(db, context, (tx) =>
      completeIfDone(tx, caller, requestId, state.subject, ROUTE_EXECUTE, outstanding),
    );
  } catch (error) {
    throw privacyProblem(error);
  }
}

/**
 * An officer confirms a manual erasure step done outside IVU's code (the
 * identity-provider account in the pilot); the request completes when it was
 * the last pending task.
 */
export async function confirmErasureTask(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string; readonly target: ErasureTarget },
): Promise<RequestOutcome> {
  const { caller, requestId, target } = request;
  // The invitations step closes only once every invitation the erasure
  // recorded for review is resolved (commit review of PR #91).
  if (target === 'invitations' && (await openInvitationCandidates(db, caller, requestId)) > 0) {
    throw new ConflictException({ code: 'privacy.invitations_unresolved' });
  }
  // Read in their own transactions (D9): the subject, then whether a lead
  // converted from them still has its key.
  const subject = await withTransactionContext(
    db,
    staffContext(caller),
    async (tx) => (await requestRow(tx, requestId)).subject_person_id,
  );
  const outstanding = await leadKeysPending(db, staffContext(caller), subject);
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_erasure.task_done',
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      const task = await tx.execute<{ manual: boolean; status: string }>(
        sql`SELECT t.manual, t.status FROM privacy.dsr_tasks t
             WHERE t.tenant_id = ${HQ_TENANT_ID}::uuid AND t.request_id = ${requestId}::uuid
               AND t.target = ${target}`,
      );
      const found = task.rows[0];
      if (found === undefined) throw new NotFoundException();
      if (!found.manual || found.status !== 'pending' || row.status !== 'approved') {
        throw new ConflictException({ code: 'privacy.task_change_invalid' });
      }
      // No erasure step under a legal hold, manual ones included (security
      // review of PR #91); the task guard checks it again under the lock.
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(738685, 24)`);
      if (await personOnHold(tx, row.subject_person_id)) {
        throw new ConflictException({ code: 'privacy.legal_hold_active' });
      }
      const route = auditRoute(request.idempotency);
      await markTaskDone(tx, caller, requestId, row.subject_person_id, target, route);
      await completeIfDone(tx, caller, requestId, row.subject_person_id, route, outstanding);
      return requestId;
    },
  );
  return readAfter(db, caller, outcome);
}

/**
 * Closes an approved erasure that a later legal hold stopped, as refused
 * with the basis `legal_hold` (task 67c follow-ups; SEC-08). The guard
 * allows it only while a hold of the person that another officer placed is
 * active; steps already done stay done, pending ones stay pending.
 */
export async function closeHeldErasure(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.rejected',
    reasonCode: 'legal_hold',
    expect: (row) => {
      if (row.kind !== 'erase' || row.status !== 'approved') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
    },
    update: () => sql`status = 'rejected', refusal_basis = 'legal_hold'`,
  });
}
