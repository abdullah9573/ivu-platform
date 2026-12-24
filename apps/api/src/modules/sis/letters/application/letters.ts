import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  LetterDownload,
  LetterFacts,
  LetterQueuePage,
  OwnLetter,
  OwnLetterList,
  RegistrarLetter,
  RejectLetterRequest,
  RequestLetterRequest,
  RevokeLetterRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  decodeIdCursor,
  encodeIdCursor,
  executeIdempotent,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { storeGeneratedFile, type ObjectStorage, type ObjectWriter } from '../../../files/index.js';
import { readPersonName } from '../../../identity/index.js';
import { letterFactsDigest } from '../domain/letter-facts.js';
import { LetterRenderError, renderLetterPdf } from '../domain/letter-pdf.js';
import { letterReferenceHash, newLetterReference } from '../domain/letter-reference.js';

// Enrolment letters (Milestone 1 task 58; SRS CMS-SIS-06 "with approval and
// audit"; migration 20261230300200). Every read and write is one call to a
// definer of fn_sis_letters, which checks the caller again; the API writes
// the audit event of each step in the same transaction (SEC-07, codes and
// ids only).
//
// Approval, in order: the letter's facts from the record (sis), the
// student's name (core, decrypted for the approving registrar, metered),
// the PDF with a new verification reference, the generated file (files:
// row, object, upload mark; the worker then checks it like any upload),
// and last the issue in one sis transaction with its idempotency key and
// audit event. The issue definer recomputes the facts' digest from the
// record and accepts only the caller's generated file for this student, so
// the letter states what the record holds at issue (task 58 "matches the
// record"). If the issue then fails (another registrar decided first, the
// record changed, the UTC date turned), the generated file stays behind as
// a checked file that no letter points at: nobody can download it (the
// generic file routes refuse a generated purpose, and the student's route
// serves only the issued letter's file), but it is kept until purged.
// TODO(M1-46): purge `sis.enrolment_letter` files that no letter points at
// after a grace period, with the other retention purges.

/** The signed-in staff member and their server-side scope. */
export interface LetterCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A write of the student or the registrar. */
export interface LetterWrite<C> {
  readonly caller: C;
  readonly idempotency: IdempotencyRequest;
}

/** The outcome of a write with the letter after it. */
export interface LetterOutcome<B> {
  readonly outcome: IdempotentOutcome<string>;
  readonly body: B;
}

/** How long a download link lives (the files rule of task 6). */
const DOWNLOAD_WINDOW_SECONDS = 60;

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

const REFUSALS: Readonly<Record<string, 403 | 404 | 409 | 422 | 429>> = {
  'sis.permission_denied': 403,
  'sis.letter_own': 403,
  'sis.letter_not_found': 404,
  'sis.letter_enrollment_invalid': 404,
  'sis.letter_enrollment_inactive': 409,
  'sis.letter_not_requested': 409,
  'sis.letter_not_issued': 409,
  'sis.version_conflict': 409,
  'sis.letter_facts_changed': 409,
  'sis.letter_file_invalid': 409,
  'sis.letter_file_not_ready': 409,
  'sis.letter_transition_invalid': 409,
  'sis.letter_immutable': 409,
  'sis.page_invalid': 422,
  'sis.letter_limit': 429,
};

function refusalCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const state = (current as { code?: unknown }).code;
    if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
      return /^(sis\.[a-z_]+):/.exec(current.message)?.[1];
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * A fixed problem for a refusal of the letter definers (threat model
 * API-8: a database message never reaches the client); anything else is
 * returned unchanged.
 */
export function letterProblem(error: unknown): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof LetterRenderError) {
    return new UnprocessableEntityException({ code: error.code });
  }
  const code = refusalCode(error);
  const status = code === undefined ? undefined : REFUSALS[code];
  switch (status) {
    case 403:
      return new ForbiddenException({ code });
    case 404:
      return new NotFoundException();
    case 409:
      return new ConflictException({ code });
    case 422:
      return new UnprocessableEntityException({ code });
    case 429:
      return new HttpException({ code }, HttpStatus.TOO_MANY_REQUESTS);
    default:
      return error;
  }
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw letterProblem(error);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The student's self scope: no tenant, their own rows only (D4). */
function selfContext(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

/** The registrar's own scope, which must hold HQ (the route checked the code there). */
function registrarContext(caller: LetterCaller): TransactionContext {
  if (!caller.tenantIds.includes(HQ_TENANT_ID)) throw new NotFoundException();
  return { tenantIds: caller.tenantIds, personId: caller.personId, scopeAll: false };
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function civil(value: Date | string | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/** The audit event of one letter step, on HQ's stream: ids and codes only (D12). */
function auditLetter(
  tx: ContextTransaction,
  input: {
    readonly personId: string;
    readonly action: string;
    readonly letterId: string;
    readonly route: string;
    readonly category: 'admin' | 'api_activity' | 'data_access';
    readonly reasonCode?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  return writeAuditEvent(tx, {
    tenantId: HQ_TENANT_ID,
    occurredAt: new Date(),
    category: input.category,
    action: input.action,
    outcome: 'success',
    severity: 'info',
    actor: { type: 'person', id: input.personId },
    target: { type: 'sis.enrolment_letter', id: input.letterId, tenantId: HQ_TENANT_ID },
    route: input.route.replace(/^[A-Z]+ /, ''),
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

// ---------------------------------------------------------------------------
// The student
// ---------------------------------------------------------------------------

interface OwnLetterRow extends Record<string, unknown> {
  id: string;
  program_enrollment_id: string;
  purpose: OwnLetter['purpose'];
  status: OwnLetter['status'];
  requested_at: Date | string;
  decided_at: Date | string | null;
  issued_on: Date | string | null;
  reject_reason_code: OwnLetter['rejectReason'];
  revoked_at: Date | string | null;
  file_state: OwnLetter['fileState'];
}

function toOwnLetter(row: OwnLetterRow): OwnLetter {
  return {
    id: row.id,
    programEnrollmentId: row.program_enrollment_id,
    purpose: row.purpose,
    status: row.status,
    requestedAt: iso(row.requested_at)!,
    decidedAt: iso(row.decided_at),
    issuedOn: civil(row.issued_on),
    rejectReason: row.reject_reason_code,
    revokedAt: iso(row.revoked_at),
    downloadable: row.file_state === 'available',
    fileState: row.file_state,
  };
}

async function ownLetters(tx: ContextTransaction): Promise<OwnLetter[]> {
  const result = await tx.execute<OwnLetterRow>(
    sql`SELECT l.id::text, l.program_enrollment_id::text, l.purpose, l.status, l.requested_at,
               l.decided_at, l.issued_on::text, l.reject_reason_code, l.revoked_at,
               l.file_state
          FROM sis.my_enrolment_letters() l`,
  );
  return result.rows.map(toOwnLetter);
}

/** The signed-in student's own letters, newest first. */
export async function listOwnLetters(db: Database, personId: string): Promise<OwnLetterList> {
  return mapped(() =>
    withTransactionContext(db, selfContext(personId), async (tx) => ({
      items: await ownLetters(tx),
    })),
  );
}

/**
 * A student asks for a letter about one of their own active enrollments.
 * Retried with the same key it answers the same letter; an open request of
 * the same enrollment is answered instead of a second one.
 */
export async function requestLetter(
  db: Database,
  write: LetterWrite<{ readonly personId: string }>,
  body: RequestLetterRequest,
): Promise<LetterOutcome<OwnLetter>> {
  const personId = write.caller.personId;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      selfContext(personId),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: personId },
      async (tx) => {
        const result = await tx.execute<{ letter_id: string; created: boolean }>(
          sql`SELECT r.letter_id::text, r.created
                FROM sis.request_enrolment_letter(${body.programEnrollmentId}::uuid,
                                                  ${body.purpose}) r`,
        );
        const row = result.rows[0]!;
        if (row.created) {
          await auditLetter(tx, {
            personId,
            action: 'sis.letter.requested',
            letterId: row.letter_id,
            route: write.idempotency.route,
            category: 'api_activity',
            reasonCode: body.purpose,
          });
        }
        return {
          result: {
            statusCode: row.created ? 201 : 200,
            resourceType: 'sis.enrolment_letter',
            resourceId: row.letter_id,
          },
          value: row.letter_id,
        };
      },
      { keySchema: 'sis' },
    ),
  );
  const letters = await listOwnLetters(db, personId);
  const letter = letters.items.find((item) => item.id === outcome.result.resourceId);
  if (letter === undefined) throw new NotFoundException();
  return { outcome, body: letter };
}

/**
 * A short-lived link to one of the student's own issued letters, once the
 * worker made its file available (clean scan, pinned version); audited
 * before the link exists.
 */
export async function issueOwnLetterDownload(
  db: Database,
  storage: ObjectStorage,
  input: { readonly personId: string; readonly letterId: string; readonly route: string },
): Promise<LetterDownload> {
  const file = await mapped(() =>
    withTransactionContext(db, selfContext(input.personId), async (tx) => {
      const result = await tx.execute<{
        file_id: string;
        object_key: string;
        version_id: string;
        content_type: string;
      }>(
        sql`SELECT f.file_id::text, f.object_key, f.version_id, f.content_type
              FROM sis.own_enrolment_letter_file(${input.letterId}::uuid) f`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      await auditLetter(tx, {
        personId: input.personId,
        action: 'sis.letter.download_issued',
        letterId: input.letterId,
        route: input.route,
        category: 'data_access',
      });
      return row;
    }),
  );
  const get = await storage.presignDownload({
    key: file.object_key,
    versionId: file.version_id,
    contentType: file.content_type,
    fileName: `enrolment-letter-${input.letterId}.pdf`,
    expiresInSeconds: DOWNLOAD_WINDOW_SECONDS,
  });
  return { url: get.url, expiresAt: get.expiresAt.toISOString() };
}

// ---------------------------------------------------------------------------
// The registrar
// ---------------------------------------------------------------------------

interface QueueRow extends Record<string, unknown> {
  id: string;
  student_id: string;
  student_number: string;
  program_enrollment_id: string;
  purpose: OwnLetter['purpose'];
  status: OwnLetter['status'];
  requested_at: Date | string;
  decided_at: Date | string | null;
  issued_on: string | null;
  row_version: number;
}

/** The registrar's queue of one status, newest first, in keyset pages. */
export async function listLetterQueue(
  db: Database,
  caller: LetterCaller,
  query: { readonly status: OwnLetter['status']; readonly limit: number; readonly cursor?: string },
): Promise<LetterQueuePage> {
  const beforeId = query.cursor === undefined ? null : decodeIdCursor(query.cursor);
  if (query.cursor !== undefined && beforeId === undefined) {
    throw new UnprocessableEntityException({ code: 'pagination.cursor_invalid' });
  }
  const rows = await mapped(() =>
    withTransactionContext(db, registrarContext(caller), async (tx) => {
      const result = await tx.execute<QueueRow>(
        sql`SELECT q.id::text, q.student_id::text, q.student_number,
                   q.program_enrollment_id::text, q.purpose, q.status, q.requested_at,
                   q.decided_at, q.issued_on::text, q.row_version
              FROM sis.enrolment_letter_queue(${query.status}, ${query.limit + 1}::integer,
                                              ${beforeId ?? null}::uuid) q`,
      );
      return result.rows;
    }),
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      studentId: row.student_id,
      studentNumber: row.student_number,
      programEnrollmentId: row.program_enrollment_id,
      purpose: row.purpose,
      status: row.status,
      requestedAt: iso(row.requested_at)!,
      decidedAt: iso(row.decided_at),
      issuedOn: civil(row.issued_on),
      rowVersion: row.row_version,
    })),
    nextCursor: rows.length > query.limit && last !== undefined ? encodeIdCursor(last.id) : null,
  };
}

interface RegistrarRow extends Record<string, unknown> {
  id: string;
  student_id: string;
  program_enrollment_id: string;
  purpose: OwnLetter['purpose'];
  status: OwnLetter['status'];
  requested_at: Date | string;
  decided_by: string | null;
  decided_at: Date | string | null;
  reject_reason_code: RegistrarLetter['rejectReason'];
  revoked_at: Date | string | null;
  revoke_reason_code: RegistrarLetter['revokeReason'];
  row_version: number;
  issued_on: string | null;
  student_number: string | null;
  program_code: string | null;
  program_name: string | null;
  program_version_no: number | null;
  qualification_level: LetterFacts['qualificationLevel'] | null;
  awarding_body: string | null;
  delivery_mode: LetterFacts['deliveryMode'] | null;
  started_on: string | null;
  duration_months: number | null;
  file_state: RegistrarLetter['fileState'];
}

function factsOf(row: RegistrarRow): LetterFacts | null {
  if (
    row.issued_on === null ||
    row.student_number === null ||
    row.program_code === null ||
    row.program_name === null ||
    row.program_version_no === null ||
    row.qualification_level === null ||
    row.awarding_body === null ||
    row.delivery_mode === null ||
    row.started_on === null ||
    row.duration_months === null
  ) {
    return null;
  }
  return {
    studentNumber: row.student_number,
    programCode: row.program_code,
    programName: row.program_name,
    programVersionNo: row.program_version_no,
    qualificationLevel: row.qualification_level,
    awardingBody: row.awarding_body,
    deliveryMode: row.delivery_mode,
    startedOn: row.started_on,
    durationMonths: row.duration_months,
    issuedOn: row.issued_on,
  };
}

async function registrarRow(tx: ContextTransaction, letterId: string): Promise<RegistrarRow> {
  const result = await tx.execute<RegistrarRow>(
    sql`SELECT r.id::text, r.student_id::text, r.program_enrollment_id::text, r.purpose,
               r.status, r.requested_at, r.decided_by::text, r.decided_at, r.reject_reason_code,
               r.revoked_at, r.revoke_reason_code, r.row_version, r.issued_on::text,
               r.student_number, r.program_code, r.program_name, r.program_version_no,
               r.qualification_level, r.awarding_body, r.delivery_mode, r.started_on::text,
               r.duration_months, r.file_state
          FROM sis.enrolment_letter_for_registrar(${letterId}::uuid) r`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return row;
}

/** The student's name from their record, decrypted for the registrar (core only, D9). */
async function studentName(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LetterCaller,
  studentId: string,
): Promise<{ readonly givenName: string; readonly familyName: string } | undefined> {
  return withTransactionContext(db, registrarContext(caller), (tx) =>
    readPersonName(tx, keyStore, { kind: 'person', id: caller.personId }, studentId),
  );
}

function toRegistrarLetter(
  row: RegistrarRow,
  name: { readonly givenName: string; readonly familyName: string } | undefined,
): RegistrarLetter {
  return {
    id: row.id,
    studentId: row.student_id,
    programEnrollmentId: row.program_enrollment_id,
    purpose: row.purpose,
    status: row.status,
    requestedAt: iso(row.requested_at)!,
    decidedBy: row.decided_by,
    decidedAt: iso(row.decided_at),
    rejectReason: row.reject_reason_code,
    revokedAt: iso(row.revoked_at),
    revokeReason: row.revoke_reason_code,
    rowVersion: row.row_version,
    studentName: name === undefined ? null : `${name.givenName} ${name.familyName}`.trim(),
    facts: factsOf(row),
    fileState: row.file_state,
  };
}

/**
 * One letter for the registrar with the facts it states (or would state
 * today) and the student's name; the read is audited (it shows a person's
 * record).
 */
export async function readRegistrarLetter(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: LetterCaller,
  letterId: string,
  route: string,
): Promise<RegistrarLetter> {
  const row = await mapped(() =>
    withTransactionContext(db, registrarContext(caller), async (tx) => {
      const found = await registrarRow(tx, letterId);
      await auditLetter(tx, {
        personId: caller.personId,
        action: 'sis.letter.read',
        letterId,
        route,
        category: 'data_access',
      });
      return found;
    }),
  );
  return toRegistrarLetter(row, await studentName(db, keyStore, caller, row.student_id));
}

/** The registrar's view after a write, without another audited read. */
async function letterAfter(
  db: Database,
  caller: LetterCaller,
  letterId: string,
): Promise<RegistrarLetter> {
  const row = await mapped(() =>
    withTransactionContext(db, registrarContext(caller), (tx) => registrarRow(tx, letterId)),
  );
  return toRegistrarLetter(row, undefined);
}

/**
 * A step that is already done answers its stored result on a retry with
 * the same key (no second file, no second audit event); without the key
 * it is refused with `code`.
 */
function replayOnly(
  db: Database,
  caller: LetterCaller,
  idempotency: IdempotencyRequest,
  code: string,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      registrarContext(caller),
      { ...idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      () => Promise.reject(new ConflictException({ code })),
      { keySchema: 'sis' },
    ),
  );
}

/** What approval needs besides the database: the key store and the file writer. */
export interface LetterIssueDeps {
  readonly keyStore: PersonalDataKeyStore;
  readonly writer: ObjectWriter;
}

/**
 * A registrar approves a requested letter: the server generates it from
 * the record, stores it as a file and issues it (see the top of the file).
 */
export async function approveLetter(
  db: Database,
  deps: LetterIssueDeps,
  write: LetterWrite<LetterCaller>,
  letterId: string,
  rowVersion: number,
): Promise<LetterOutcome<RegistrarLetter>> {
  const { caller } = write;
  const row = await mapped(() =>
    withTransactionContext(db, registrarContext(caller), async (tx) => {
      const found = await registrarRow(tx, letterId);
      // The student's name is decrypted next: the read is on record first,
      // even if the letter then cannot be issued (SEC-07).
      if (found.status === 'requested') {
        await auditLetter(tx, {
          personId: caller.personId,
          action: 'sis.letter.read',
          letterId,
          route: write.idempotency.route,
          category: 'data_access',
        });
      }
      return found;
    }),
  );
  if (row.status !== 'requested') {
    const outcome = await replayOnly(db, caller, write.idempotency, 'sis.letter_not_requested');
    return { outcome, body: await letterAfter(db, caller, letterId) };
  }
  const facts = factsOf(row);
  if (facts === null) throw new ConflictException({ code: 'sis.letter_enrollment_inactive' });
  if (row.row_version !== rowVersion) throw new ConflictException({ code: 'sis.version_conflict' });
  const name = await studentName(db, deps.keyStore, caller, row.student_id);
  if (name === undefined) throw new NotFoundException();
  const reference = newLetterReference();
  const pdf = await mapped(() =>
    Promise.resolve(
      renderLetterPdf({ facts, givenName: name.givenName, familyName: name.familyName, reference }),
    ),
  );
  const fileId = await storeGeneratedFile(db, deps.writer, {
    personId: caller.personId,
    tenantId: HQ_TENANT_ID,
    purpose: 'sis.enrolment_letter',
    contentType: 'application/pdf',
    bytes: pdf,
    ownerPersonId: row.student_id,
    route: write.idempotency.route,
  });
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      registrarContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(
          sql`SELECT sis.issue_enrolment_letter(${letterId}::uuid, ${rowVersion}::integer,
                                                ${letterFactsDigest(letterId, facts)}::bytea,
                                                ${fileId}::uuid,
                                                ${letterReferenceHash(reference)!}::bytea)`,
        );
        await auditLetter(tx, {
          personId: caller.personId,
          action: 'sis.letter.issued',
          letterId,
          route: write.idempotency.route,
          category: 'admin',
        });
        return {
          result: { statusCode: 200, resourceType: 'sis.enrolment_letter', resourceId: letterId },
          value: letterId,
        };
      },
      { keySchema: 'sis' },
    ),
  );
  return { outcome, body: await letterAfter(db, caller, letterId) };
}

/** A registrar rejects a requested letter with a reason code. */
export async function rejectLetter(
  db: Database,
  write: LetterWrite<LetterCaller>,
  letterId: string,
  body: RejectLetterRequest,
): Promise<LetterOutcome<RegistrarLetter>> {
  return decide(db, write, letterId, {
    statement: sql`SELECT sis.reject_enrolment_letter(${letterId}::uuid,
                                                      ${body.rowVersion}::integer,
                                                      ${body.reason})`,
    action: 'sis.letter.rejected',
    reasonCode: body.reason,
  });
}

/** A registrar revokes an issued letter: the public check answers `revoked` from then on. */
export async function revokeLetter(
  db: Database,
  write: LetterWrite<LetterCaller>,
  letterId: string,
  body: RevokeLetterRequest,
): Promise<LetterOutcome<RegistrarLetter>> {
  return decide(db, write, letterId, {
    statement: sql`SELECT sis.revoke_enrolment_letter(${letterId}::uuid,
                                                      ${body.rowVersion}::integer,
                                                      ${body.reason})`,
    action: 'sis.letter.revoked',
    reasonCode: body.reason,
  });
}

async function decide(
  db: Database,
  write: LetterWrite<LetterCaller>,
  letterId: string,
  step: {
    readonly statement: ReturnType<typeof sql>;
    readonly action: string;
    readonly reasonCode: string;
  },
): Promise<LetterOutcome<RegistrarLetter>> {
  const { caller } = write;
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      registrarContext(caller),
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: caller.personId },
      async (tx) => {
        await tx.execute(step.statement);
        await auditLetter(tx, {
          personId: caller.personId,
          action: step.action,
          letterId,
          route: write.idempotency.route,
          category: 'admin',
          reasonCode: step.reasonCode,
        });
        return {
          result: { statusCode: 200, resourceType: 'sis.enrolment_letter', resourceId: letterId },
          value: letterId,
        };
      },
      { keySchema: 'sis' },
    ),
  );
  return { outcome, body: await letterAfter(db, caller, letterId) };
}
