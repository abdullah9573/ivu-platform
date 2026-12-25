import { ConflictException, NotFoundException } from '@nestjs/common';
import type {
  LetterFacts,
  OwnLetter,
  RegistrarLetter,
  RejectLetterRequest,
  RevokeLetterRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { storeGeneratedFile, type ObjectWriter } from '../../../files/index.js';
import { readPersonName } from '../../../identity/index.js';
import { letterFactsDigest } from '../domain/letter-facts.js';
import { renderLetterPdf } from '../domain/letter-pdf.js';
import { letterReferenceHash, newLetterReference } from '../domain/letter-reference.js';
import {
  auditLetter,
  iso,
  mapped,
  registrarContext,
  type LetterCaller,
  type LetterOutcome,
  type LetterWrite,
} from './letter-access.js';

// The registrar's enrolment letter steps (Milestone 1 task 58; SRS
// CMS-SIS-06 "with approval and audit"), split from letters.ts (size rule
// SIZE-1); the order of approval is described at the top of letters.ts.

// ---------------------------------------------------------------------------
// The registrar
// ---------------------------------------------------------------------------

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
 * the record, stores it as a file and issues it (see the top of letters.ts).
 */
export async function approveLetter(
  db: Database,
  deps: LetterIssueDeps,
  write: LetterWrite<LetterCaller>,
  letterId: string,
  rowVersion: number,
): Promise<LetterOutcome<RegistrarLetter>> {
  const { caller } = write;
  const row = await readForApproval(db, write, letterId);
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
  const issued = { letterId, rowVersion, facts, fileId, reference };
  const outcome = await issueStoredLetter(db, write, issued);
  return { outcome, body: await letterAfter(db, caller, letterId) };
}

/**
 * The letter's row for approval; a requested one's read is audited first,
 * since the student's name is decrypted next, even if the letter then
 * cannot be issued (SEC-07).
 */
async function readForApproval(
  db: Database,
  write: LetterWrite<LetterCaller>,
  letterId: string,
): Promise<RegistrarRow> {
  const { caller } = write;
  return mapped(() =>
    withTransactionContext(db, registrarContext(caller), async (tx) => {
      const found = await registrarRow(tx, letterId);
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
}

/** What the issue step records: the letter, the facts and file it was made from. */
interface StoredLetter {
  readonly letterId: string;
  readonly rowVersion: number;
  readonly facts: LetterFacts;
  readonly fileId: string;
  readonly reference: string;
}

/** Issues the stored letter in one sis transaction with its key and audit event. */
function issueStoredLetter(
  db: Database,
  write: LetterWrite<LetterCaller>,
  letter: StoredLetter,
): Promise<IdempotentOutcome<string>> {
  const { caller } = write;
  const { letterId, rowVersion, facts, fileId, reference } = letter;
  return mapped(() =>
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
