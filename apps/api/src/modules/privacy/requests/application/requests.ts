import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type {
  CreatePrivacyRequestRequest,
  CreateSelfPrivacyRequestRequest,
  ExtendPrivacyRequestRequest,
  PrivacyRequest,
  PrivacyRequestPage,
  PrivacyRequestStatus,
  RejectPrivacyRequestRequest,
  SelfPrivacyRequest,
  SelfPrivacyRequestPage,
  VerifyIdentityRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  encodeIdCursor,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { leadKeysPending } from '../../../admissions/index.js';
import {
  auditPrivacy,
  auditRoute,
  privacyWrite,
  selfContext,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';
import { RequestRuleError, extendedDueAt } from '../domain/request-rules.js';
import {
  REQUEST_COLUMNS,
  availableExports,
  readExportSummaries,
  readRequestIn,
  readTasks,
  requestRow,
  toPrivacyRequest,
  toSelfRequest,
  type RequestRow,
} from '../infrastructure/request-store.js';

// Data-subject requests (Milestone 1 task 46; SRS SEC-08, TEN-06; data
// model 2.3). A person asks for their own data (self routes); a privacy
// officer records a request received another way, which a second officer
// accepts before anyone works it; an officer verifies the person's
// identity, may extend the deadline once, rejects with a legal basis or
// completes a correction. Export and erasure steps are in exports.ts and
// erasure.ts. The database guard holds every step and who may take it.

/** What every write needs from the request, all from the server side. */
export interface PrivacyWrite {
  readonly caller: PrivacyCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A request written or replayed, re-read in the caller's view. */
export interface RequestOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly request: PrivacyRequest;
}

/** A self request written or replayed. */
export interface SelfRequestOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly request: SelfPrivacyRequest;
}

// ---------------------------------------------------------------------------
// The subject's own requests
// ---------------------------------------------------------------------------

async function readSelfIn(tx: ContextTransaction, requestId: string): Promise<SelfPrivacyRequest> {
  const row = await requestRow(tx, requestId);
  const available = await availableExports(tx, [row.id]);
  return toSelfRequest(row, available.has(row.id));
}

/** One of the caller's own requests; anyone else's answers 404. */
export async function readSelfRequest(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<SelfPrivacyRequest> {
  return withTransactionContext(db, selfContext(caller), (tx) => readSelfIn(tx, requestId));
}

/** The caller's own requests, newest first. */
export async function listSelfRequests(
  db: Database,
  caller: PrivacyCaller,
  query: { readonly limit: number; readonly beforeId?: string },
): Promise<SelfPrivacyRequestPage> {
  return withTransactionContext(db, selfContext(caller), async (tx) => {
    const result = await tx.execute<RequestRow>(
      sql`SELECT ${REQUEST_COLUMNS} FROM privacy.dsr_requests r
           WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
             AND r.subject_person_id = ${caller.personId}::uuid
             ${query.beforeId === undefined ? sql`` : sql`AND r.id < ${query.beforeId}::uuid`}
           ORDER BY r.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const available = await availableExports(
      tx,
      rows.map((row) => row.id),
    );
    const last = rows.at(-1);
    return {
      items: rows.map((row) => toSelfRequest(row, available.has(row.id))),
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

/**
 * The signed-in person asks about their own data (SEC-08): never for
 * someone else (the subject is the caller, set here and checked by the
 * database). One open request per kind.
 */
export async function createSelfRequest(
  db: Database,
  request: PrivacyWrite & { readonly body: CreateSelfPrivacyRequestRequest },
): Promise<SelfRequestOutcome> {
  const { caller, body } = request;
  const context = selfContext(caller);
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context,
      idempotency: request.idempotency,
      action: 'privacy.dsr_request.created',
      targetType: 'privacy.dsr_request',
      resourceType: 'privacy.dsr_request',
      statusCode: 201,
    },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO privacy.dsr_requests (tenant_id, subject_person_id, kind, rectify_fields,
                                               received_via)
            VALUES (${HQ_TENANT_ID}::uuid, ${caller.personId}::uuid, ${body.kind},
                    ${body.rectifyFields === undefined ? null : `{${body.rectifyFields.join(',')}}`}::text[],
                    'self_service')
            RETURNING id::text AS id`,
      );
      const id = inserted.rows[0]!.id;
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_request.created',
        reasonCode: body.kind,
        targetType: 'privacy.dsr_request',
        targetId: id,
        subjectPersonId: caller.personId,
        route: auditRoute(request.idempotency),
      });
      return id;
    },
  );
  return {
    outcome,
    request: await readSelfRequest(db, caller, outcome.result.resourceId!),
  };
}

// ---------------------------------------------------------------------------
// The officer's queue
// ---------------------------------------------------------------------------

/** One request with its tasks and export, for privacy officers and export approvers. */
export async function readPrivacyRequest(
  db: Database,
  caller: PrivacyCaller,
  requestId: string,
): Promise<PrivacyRequest> {
  const context = staffContext(caller);
  const request = await withTransactionContext(db, context, (tx) => readRequestIn(tx, requestId));
  if (request.kind !== 'erase' || request.status !== 'approved') return request;
  // What keeps the approved erasure open, for the officer (task 24): a hold
  // of the subject (privacy), a converted lead's key still pending
  // (admissions, its own transaction, D9).
  const held = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ held: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM privacy.legal_holds h
                          WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid AND h.scope_type = 'person'
                            AND h.scope_id = ${request.subjectPersonId}::uuid
                            AND h.released_at IS NULL) AS held`,
    );
    return result.rows[0]?.held === true;
  });
  const keysPending = await leadKeysPending(db, context, request.subjectPersonId);
  return {
    ...request,
    completionBlockers: [
      ...(held ? (['legal_hold'] as const) : []),
      ...(keysPending ? (['lead_key_destruction_pending'] as const) : []),
    ],
  };
}

/** The request queue, oldest first (the deadline order), optionally by status. */
export async function listPrivacyRequests(
  db: Database,
  caller: PrivacyCaller,
  query: {
    readonly limit: number;
    readonly afterId?: string;
    readonly status?: PrivacyRequestStatus;
  },
): Promise<PrivacyRequestPage> {
  return withTransactionContext(db, staffContext(caller), async (tx) => {
    const result = await tx.execute<RequestRow>(
      sql`SELECT ${REQUEST_COLUMNS} FROM privacy.dsr_requests r
           WHERE r.tenant_id = ${HQ_TENANT_ID}::uuid
             ${query.status === undefined ? sql`` : sql`AND r.status = ${query.status}`}
             ${query.afterId === undefined ? sql`` : sql`AND r.id > ${query.afterId}::uuid`}
           ORDER BY r.id
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const ids = rows.map((row) => row.id);
    const tasks = await readTasks(tx, ids);
    const exports = await readExportSummaries(tx, ids);
    const last = rows.at(-1);
    return {
      items: rows.map((row) =>
        toPrivacyRequest(row, tasks.get(row.id) ?? [], exports.get(row.id) ?? null),
      ),
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

/** Re-reads a request after a write, in the caller's view. */
export async function readAfter(
  db: Database,
  caller: PrivacyCaller,
  outcome: IdempotentOutcome<string>,
): Promise<RequestOutcome> {
  const id = outcome.result.resourceId;
  if (id === null) throw new Error('privacy.request_result_invalid');
  return { outcome, request: await readPrivacyRequest(db, caller, id) };
}

/**
 * A privacy officer records a request received by email, post, phone or in
 * person. It stays `received` until a second officer accepts it (staff
 * acting for someone need a second approver).
 */
export async function createRequestForSubject(
  db: Database,
  request: PrivacyWrite & { readonly body: CreatePrivacyRequestRequest },
): Promise<RequestOutcome> {
  const { caller, body } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: 'privacy.dsr_request.created',
      targetType: 'privacy.dsr_request',
      resourceType: 'privacy.dsr_request',
      statusCode: 201,
    },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO privacy.dsr_requests (tenant_id, subject_person_id, kind, rectify_fields,
                                               received_via)
            VALUES (${HQ_TENANT_ID}::uuid, ${body.subjectPersonId}::uuid, ${body.kind},
                    ${body.rectifyFields === undefined ? null : `{${body.rectifyFields.join(',')}}`}::text[],
                    ${body.receivedVia})
            RETURNING id::text AS id`,
      );
      const id = inserted.rows[0]!.id;
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: 'privacy.dsr_request.created',
        reasonCode: body.receivedVia,
        targetType: 'privacy.dsr_request',
        targetId: id,
        subjectPersonId: body.subjectPersonId,
        route: auditRoute(request.idempotency),
      });
      return id;
    },
  );
  return readAfter(db, caller, outcome);
}

/**
 * One officer step on a request: the update names only what the step needs;
 * the guard sets who acted and when, and refuses anything else.
 */
async function stepRequest(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
  step: {
    readonly action: string;
    readonly reasonCode?: string;
    readonly expect?: (row: RequestRow) => void;
    readonly update: (row: RequestRow) => ReturnType<typeof sql>;
  },
): Promise<RequestOutcome> {
  const { caller, requestId } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: step.action,
      targetType: 'privacy.dsr_request',
      targetId: requestId,
      resourceType: 'privacy.dsr_request',
    },
    async (tx) => {
      const row = await requestRow(tx, requestId, { lock: true });
      step.expect?.(row);
      await tx.execute(
        sql`UPDATE privacy.dsr_requests SET ${step.update(row)}
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${requestId}::uuid`,
      );
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: step.action,
        ...(step.reasonCode === undefined ? {} : { reasonCode: step.reasonCode }),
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

/** The second officer accepts a request recorded for someone else (four eyes). */
export async function acceptIntake(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.intake_accepted',
    // The guard sets the accepting officer from the context.
    update: () => sql`intake_approved_by = ${request.caller.personId}::uuid`,
  });
}

/** An officer confirms the person's identity and starts work on the request. */
export async function verifyIdentity(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string; readonly body: VerifyIdentityRequest },
): Promise<RequestOutcome> {
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.identity_verified',
    reasonCode: request.body.method,
    update: () => sql`status = 'in_progress', verification_method = ${request.body.method}`,
  });
}

/** An officer moves the deadline once, at most three months after receipt in all. */
export async function extendRequest(
  db: Database,
  request: PrivacyWrite & {
    readonly requestId: string;
    readonly body: ExtendPrivacyRequestRequest;
  },
): Promise<RequestOutcome> {
  let dueAt: Date | undefined;
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.extended',
    reasonCode: request.body.reasonCode,
    expect: (row) => {
      if (row.extended_at !== null) {
        throw new ConflictException({ code: 'privacy.request_already_extended' });
      }
      try {
        dueAt = extendedDueAt(
          new Date(row.received_at as string),
          new Date(row.due_at as string),
          request.body.extensionDays,
        );
      } catch (error) {
        if (error instanceof RequestRuleError) {
          throw new UnprocessableEntityException({ code: error.code });
        }
        throw error;
      }
    },
    update: () =>
      sql`due_at = ${dueAt!.toISOString()}::timestamptz, extended_at = pg_catalog.now(),
          extension_reason_code = ${request.body.reasonCode}`,
  });
}

/** An officer refuses a request, with its legal basis. */
export async function rejectRequest(
  db: Database,
  request: PrivacyWrite & {
    readonly requestId: string;
    readonly body: RejectPrivacyRequestRequest;
  },
): Promise<RequestOutcome> {
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.rejected',
    reasonCode: request.body.refusalBasis,
    // An approved erasure is closed only on its own step-up route
    // (closeHeldErasure(); task 67c follow-ups).
    expect: (row) => {
      if (row.status === 'approved') {
        throw new ConflictException({ code: 'privacy.request_status_invalid' });
      }
    },
    update: () => sql`status = 'rejected', refusal_basis = ${request.body.refusalBasis}`,
  });
}

/** An officer records that the correction was made by the module that holds the data. */
export async function completeRectification(
  db: Database,
  request: PrivacyWrite & { readonly requestId: string },
): Promise<RequestOutcome> {
  return stepRequest(db, request, {
    action: 'privacy.dsr_request.rectified',
    update: () => sql`status = 'completed'`,
  });
}

/** Exposed for the export and erasure steps. */
export { stepRequest };
