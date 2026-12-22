import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  LegalHold,
  LegalHoldPage,
  LegalHoldStatus,
  PlaceLegalHoldRequest,
  RequestLegalHoldReleaseRequest,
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
import {
  auditPrivacy,
  auditRoute,
  iso,
  isoOrNull,
  privacyWrite,
  staffContext,
  type PrivacyCaller,
} from '../../shared/privacy-access.js';

// Legal holds (Milestone 1 task 46; SRS SEC-08; data model 2.3). A hold on a
// person stops every erasure of their data and every retention purge of it;
// a hold on a tenant stops every retention purge of its rows. Only privacy
// officers place and release holds; a release takes two of them: one asks,
// a different one releases, and neither is the held person. The guard
// privacy.guard_legal_hold_change() holds the rules for every writer and
// takes the privacy holds lock (advisory key 24).

/** What every hold write needs from the request, all from the server side. */
export interface HoldWrite {
  readonly caller: PrivacyCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A hold written or replayed, re-read in the caller's view. */
export interface HoldOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly hold: LegalHold;
}

interface HoldRow extends Record<string, unknown> {
  id: string;
  scope_type: LegalHold['scopeType'];
  scope_id: string;
  reason_code: string;
  case_reference: string;
  placed_by: string;
  placed_at: Date | string;
  release_requested_by: string | null;
  release_requested_at: Date | string | null;
  release_reason_code: string | null;
  released_by: string | null;
  released_at: Date | string | null;
  row_version: number;
}

const HOLD_COLUMNS = sql`
  h.id::text AS id, h.scope_type, h.scope_id::text AS scope_id, h.reason_code, h.case_reference,
  h.placed_by::text AS placed_by, h.placed_at, h.release_requested_by::text AS release_requested_by,
  h.release_requested_at, h.release_reason_code, h.released_by::text AS released_by,
  h.released_at, h.row_version`;

/** The status a hold's columns mean. */
export function holdStatus(row: {
  readonly released_at: unknown;
  readonly release_requested_by: unknown;
}): LegalHoldStatus {
  if (row.released_at !== null) return 'released';
  if (row.release_requested_by !== null) return 'release_requested';
  return 'active';
}

function toHold(row: HoldRow): LegalHold {
  return {
    id: row.id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    reasonCode: row.reason_code,
    caseReference: row.case_reference,
    status: holdStatus(row),
    placedBy: row.placed_by,
    placedAt: iso(row.placed_at),
    releaseRequestedBy: row.release_requested_by,
    releaseRequestedAt: isoOrNull(row.release_requested_at),
    releaseReasonCode: row.release_reason_code,
    releasedBy: row.released_by,
    releasedAt: isoOrNull(row.released_at),
    rowVersion: Number(row.row_version),
  };
}

async function holdRow(tx: ContextTransaction, holdId: string, lock = false): Promise<HoldRow> {
  const result = await tx.execute<HoldRow>(
    sql`SELECT ${HOLD_COLUMNS} FROM privacy.legal_holds h
         WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid AND h.id = ${holdId}::uuid
         ${lock ? sql`FOR NO KEY UPDATE` : sql``}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

/** One hold. */
export async function readLegalHold(
  db: Database,
  caller: PrivacyCaller,
  holdId: string,
): Promise<LegalHold> {
  return withTransactionContext(db, staffContext(caller), async (tx) =>
    toHold(await holdRow(tx, holdId)),
  );
}

/** The holds, newest first, optionally by status. */
export async function listLegalHolds(
  db: Database,
  caller: PrivacyCaller,
  query: { readonly limit: number; readonly beforeId?: string; readonly status?: LegalHoldStatus },
): Promise<LegalHoldPage> {
  const status =
    query.status === undefined
      ? sql``
      : query.status === 'released'
        ? sql`AND h.released_at IS NOT NULL`
        : query.status === 'release_requested'
          ? sql`AND h.released_at IS NULL AND h.release_requested_by IS NOT NULL`
          : sql`AND h.released_at IS NULL AND h.release_requested_by IS NULL`;
  return withTransactionContext(db, staffContext(caller), async (tx) => {
    const result = await tx.execute<HoldRow>(
      sql`SELECT ${HOLD_COLUMNS} FROM privacy.legal_holds h
           WHERE h.tenant_id = ${HQ_TENANT_ID}::uuid ${status}
             ${query.beforeId === undefined ? sql`` : sql`AND h.id < ${query.beforeId}::uuid`}
           ORDER BY h.id DESC
           LIMIT ${query.limit + 1}`,
    );
    const rows = result.rows.slice(0, query.limit);
    const last = rows.at(-1);
    return {
      items: rows.map(toHold),
      nextCursor:
        result.rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
    };
  });
}

async function holdWrite(
  db: Database,
  request: HoldWrite,
  input: { readonly action: string; readonly holdId?: string; readonly statusCode?: 200 | 201 },
  work: (tx: ContextTransaction) => Promise<{ id: string; scope?: HoldRow; reason?: string }>,
): Promise<HoldOutcome> {
  const { caller } = request;
  const outcome = await privacyWrite(
    db,
    {
      caller,
      context: staffContext(caller),
      idempotency: request.idempotency,
      action: input.action,
      targetType: 'privacy.legal_hold',
      ...(input.holdId === undefined ? {} : { targetId: input.holdId }),
      resourceType: 'privacy.legal_hold',
      ...(input.statusCode === undefined ? {} : { statusCode: input.statusCode }),
    },
    async (tx) => {
      const done = await work(tx);
      const scope = done.scope ?? (await holdRow(tx, done.id));
      await auditPrivacy(tx, {
        actorId: caller.personId,
        action: input.action,
        ...(done.reason === undefined ? {} : { reasonCode: done.reason }),
        targetType: 'privacy.legal_hold',
        targetId: done.id,
        ...(scope.scope_type === 'person' ? { subjectPersonId: scope.scope_id } : {}),
        route: auditRoute(request.idempotency),
      });
      return done.id;
    },
  );
  const id = outcome.result.resourceId;
  if (id === null) throw new Error('privacy.hold_result_invalid');
  return { outcome, hold: await readLegalHold(db, caller, id) };
}

/** A privacy officer places a hold on a person or a tenant. */
export async function placeLegalHold(
  db: Database,
  request: HoldWrite & { readonly body: PlaceLegalHoldRequest },
): Promise<HoldOutcome> {
  const { body } = request;
  return holdWrite(
    db,
    request,
    { action: 'privacy.legal_hold.placed', statusCode: 201 },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
                                           case_reference)
          VALUES (${HQ_TENANT_ID}::uuid, ${body.scopeType}, ${body.scopeId}::uuid,
                  ${body.reasonCode}, ${body.caseReference})
          RETURNING id::text AS id`,
      );
      return { id: inserted.rows[0]!.id, reason: body.reasonCode };
    },
  );
}

/** A privacy officer asks for a hold's release; a different officer must release it. */
export async function requestLegalHoldRelease(
  db: Database,
  request: HoldWrite & { readonly holdId: string; readonly body: RequestLegalHoldReleaseRequest },
): Promise<HoldOutcome> {
  const { holdId, body } = request;
  return holdWrite(
    db,
    request,
    { action: 'privacy.legal_hold.release_requested', holdId },
    async (tx) => {
      const row = await holdRow(tx, holdId, true);
      if (holdStatus(row) !== 'active') {
        throw new ConflictException({ code: 'privacy.hold_change_invalid' });
      }
      // The guard sets the asking officer and the time from the context.
      await tx.execute(
        sql`UPDATE privacy.legal_holds
               SET release_requested_by = ${request.caller.personId}::uuid,
                   release_reason_code = ${body.reasonCode}
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${holdId}::uuid`,
      );
      return { id: holdId, scope: row, reason: body.reasonCode };
    },
  );
}

/** A privacy officer withdraws or refuses a release request: the hold stays. */
export async function cancelLegalHoldRelease(
  db: Database,
  request: HoldWrite & { readonly holdId: string },
): Promise<HoldOutcome> {
  const { holdId } = request;
  return holdWrite(
    db,
    request,
    { action: 'privacy.legal_hold.release_cancelled', holdId },
    async (tx) => {
      const row = await holdRow(tx, holdId, true);
      if (holdStatus(row) !== 'release_requested') {
        throw new ConflictException({ code: 'privacy.hold_change_invalid' });
      }
      await tx.execute(
        sql`UPDATE privacy.legal_holds
               SET release_requested_by = NULL, release_reason_code = NULL
             WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${holdId}::uuid`,
      );
      return { id: holdId, scope: row };
    },
  );
}

/**
 * The second privacy officer releases the hold (never the officer who
 * asked, never the held person; the database refuses both).
 */
export async function releaseLegalHold(
  db: Database,
  request: HoldWrite & { readonly holdId: string },
): Promise<HoldOutcome> {
  const { holdId } = request;
  return holdWrite(db, request, { action: 'privacy.legal_hold.released', holdId }, async (tx) => {
    const row = await holdRow(tx, holdId, true);
    if (holdStatus(row) !== 'release_requested') {
      throw new ConflictException({ code: 'privacy.hold_change_invalid' });
    }
    await tx.execute(
      sql`UPDATE privacy.legal_holds SET released_by = ${request.caller.personId}::uuid
           WHERE tenant_id = ${HQ_TENANT_ID}::uuid AND id = ${holdId}::uuid`,
    );
    return { id: holdId, scope: row, reason: row.release_reason_code ?? undefined };
  });
}
