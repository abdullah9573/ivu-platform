import { NotFoundException } from '@nestjs/common';
import type {
  LetterDownload,
  OwnLetter,
  OwnLetterList,
  RequestLetterRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import { type ObjectStorage } from '../../../files/index.js';
import {
  auditLetter,
  civil,
  iso,
  mapped,
  selfContext,
  DOWNLOAD_WINDOW_SECONDS,
  type LetterOutcome,
  type LetterWrite,
} from './letter-access.js';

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
// TODO(M2-9): purge `sis.enrolment_letter` files that no letter points at
// after a grace period, with the other retention purges.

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

// The shared callers and refusals and the registrar's steps live in their
// own files (size rule SIZE-1); exported from here too, so callers are
// unchanged.
export { letterProblem } from './letter-access.js';
export type { LetterCaller, LetterOutcome, LetterWrite } from './letter-access.js';
export { listLetterQueue } from './letter-queue.js';
export {
  approveLetter,
  readRegistrarLetter,
  rejectLetter,
  revokeLetter,
} from './letters-registrar.js';
export type { LetterIssueDeps } from './letters-registrar.js';
