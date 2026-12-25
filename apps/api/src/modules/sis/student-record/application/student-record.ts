import {
  AcademicHistorySchema,
  FormAnswersSchema,
  type AcademicHistory,
  type Accommodation,
  type RecordAccommodationRequest,
} from '@ivu/contracts';
import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  getCorrelationId,
  personKeyId,
  withTransactionContext,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  STRUCTURE_READ_TIMEOUT_MS,
  structureContext,
  type StructureWriteRequest,
} from '../../academic-structure/application/structure-access.js';
import { courseProblem } from '../../course-registration/application/course-registration.js';
import { accommodationOf, decryptOrNull, type AccommodationRow } from './accommodation-rows.js';

// The student record: academic history and accommodations (Milestone 1 task
// 67; SRS CMS-SIS-01, NFR-06; data model 2.7, 2.16; database design D14,
// D15; Decisions 46; migrations 20261230700000 to 20261230700600).
//
// Every read and write is a definer that checks its caller again in the
// database: the history for the student or the HQ registrar
// (`sis.record.manage`), the accommodations for the student or the HQ
// registrar (`sis.accommodation.read`, every read audited), and a new
// accommodation only by the HQ support specialist who holds the agreed
// accessibility case. Personal values are decrypted here only, through the
// key store, for the reader in hand (decrypts metered per principal): the
// applicant's highest qualification (the person's key, D14) and an
// accommodation's details (the row's own key, D15). A refusal is a fixed
// code, never a database message (PG-8).

/** The reader of the record, from the guards. */
export interface RecordReader {
  readonly personId: string;
  readonly context: TransactionContext;
}

/** The signed-in student's own self scope (D4). */
export function selfReader(personId: string): RecordReader {
  return { personId, context: { tenantIds: [], personId, scopeAll: false } };
}

/** A staff member's own scope (never all-tenant scope). */
export function staffReader(caller: {
  personId: string;
  tenantIds: readonly string[];
}): RecordReader {
  return { personId: caller.personId, context: structureContext(caller) };
}

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw courseProblem(error);
  }
}

/** The highest qualification of decrypted answers; null for a bad value (never a 500). */
function qualificationOf(plain: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(plain);
  } catch {
    return null;
  }
  const parsed = FormAnswersSchema.safeParse(value);
  return parsed.success ? parsed.data.highestQualification : null;
}

interface HistoryDocument {
  readonly [key: string]: unknown;
}

function instant(value: unknown): string | null {
  return typeof value === 'string' ? new Date(value).toISOString() : null;
}

/**
 * The student's read-only academic history for the student or the HQ
 * registrar (CMS-SIS-01), or undefined for an unknown student. A registrar's
 * read is audited by the definer.
 */
export async function readAcademicHistory(
  db: Database,
  keyStore: PersonalDataKeyStore,
  reader: RecordReader,
  studentId: string,
): Promise<AcademicHistory | undefined> {
  const document = await mapped(() =>
    withTransactionContext(
      db,
      reader.context,
      async (tx) => {
        const result = await tx.execute<{ history: HistoryDocument | null }>(
          sql`SELECT sis.academic_history(${studentId}::uuid,
                                          ${getCorrelationId() ?? null}::uuid) AS history`,
        );
        return result.rows[0]?.history ?? null;
      },
      { statementTimeoutMs: STRUCTURE_READ_TIMEOUT_MS },
    ),
  );
  if (document === null) return undefined;
  const programs = [];
  for (const row of (document.programs as HistoryDocument[] | undefined) ?? []) {
    programs.push(await historyProgram(keyStore, reader, row));
  }
  return AcademicHistorySchema.parse({
    studentId: document.studentId,
    studentNumber: document.studentNumber,
    programs,
    courses: ((document.courses as HistoryDocument[] | undefined) ?? []).map((row) => ({
      ...row,
      enrolledAt: instant(row.enrolledAt),
      endedAt: instant(row.endedAt),
    })),
    externalCredits: ((document.externalCredits as HistoryDocument[] | undefined) ?? []).map(
      (row) => ({ ...row, approvedAt: instant(row.approvedAt) }),
    ),
  });
}

/** One program of the history, with its admission and the decrypted qualification. */
async function historyProgram(
  keyStore: PersonalDataKeyStore,
  reader: RecordReader,
  row: HistoryDocument,
): Promise<Record<string, unknown>> {
  const admission = row.admission as HistoryDocument | null;
  let highestQualification: string | null = null;
  if (
    admission !== null &&
    typeof admission.answersDekId === 'string' &&
    typeof admission.answersEnc === 'string'
  ) {
    const plain = await decryptOrNull(
      keyStore,
      reader.personId,
      admission.answersDekId,
      Buffer.from(admission.answersEnc, 'base64'),
    );
    // Only the qualification is shown: the answers also hold the birth
    // date and residence, which the history does not need (SEC-08).
    highestQualification = plain === null ? null : qualificationOf(plain);
  }
  return {
    programEnrollmentId: row.programEnrollmentId,
    status: row.status,
    startedOn: row.startedOn,
    completedOn: row.completedOn ?? null,
    program: {
      programVersionId: row.programVersionId,
      code: row.programCode,
      name: row.programName,
      versionNo: row.versionNo,
    },
    cohort: { intakeId: row.intakeId, sessionName: row.sessionName },
    admission:
      admission === null
        ? null
        : {
            applicationNumber: admission.applicationNumber,
            submittedAt: instant(admission.submittedAt),
            highestQualification,
            documents: ((admission.documents as HistoryDocument[] | undefined) ?? []).map(
              (document_) => ({
                kind: document_.kind,
                attachedAt: instant(document_.attachedAt),
                verified: document_.verified,
              }),
            ),
          },
  };
}

/**
 * A student's accommodations for the student or the HQ registrar only
 * (Decisions 46); the definer audits every read (D15). Unknown student: 404.
 */
export async function readAccommodations(
  db: Database,
  keyStore: PersonalDataKeyStore,
  reader: RecordReader,
  studentId: string,
): Promise<Accommodation[]> {
  // The read is audited, so it runs on the writer (the audit insert).
  const rows = await mapped(() =>
    withTransactionContext(db, reader.context, async (tx) => {
      const result = await tx.execute<AccommodationRow>(
        sql`SELECT a.id::text, a.accommodation_type, a.label, a.extra_time_bp, a.dek_id::text,
                   a.details_enc, a.valid_from, a.valid_to, a.replaces_id::text, a.ended_at,
                   a.end_reason, a.key_destroyed
              FROM sis.student_accommodations_v2(${studentId}::uuid,
                                                 ${getCorrelationId() ?? null}::uuid) a`,
      );
      return result.rows;
    }),
  );
  const accommodations: Accommodation[] = [];
  for (const row of rows)
    accommodations.push(await accommodationOf(keyStore, reader.personId, row));
  return accommodations;
}

/**
 * The HQ support specialist records an accommodation from an agreed
 * accessibility case they hold (task 55 hand-over, D15), at most once per
 * Idempotency-Key. The row gets its own data key; the details, when given,
 * are encrypted under it before the database sees them.
 */
export async function recordAccommodation(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: StructureWriteRequest,
  ticketId: string,
  body: RecordAccommodationRequest,
): Promise<{ readonly outcome: IdempotentOutcome<string>; readonly id: string }> {
  // The key is made before the transaction (the key store is outside it); a
  // refused or replayed request leaves an unused key, which holds nothing.
  // Each row key is destroyed on the student's erasure or under the
  // retention rule `accommodation` (task 67c, accommodation-privacy.ts).
  const dekId = await keyStore.createDataKey();
  const details =
    body.details === undefined
      ? null
      : Buffer.from(
          (await keyStore.encrypt(personKeyId(dekId), Buffer.from(body.details, 'utf8'))).bytes,
        );
  const outcome = await mapped(() =>
    executeIdempotent(
      db,
      structureContext(request.caller),
      { ...request.idempotency, tenantId: HQ_TENANT_ID, principalId: request.caller.personId },
      async (tx) => {
        const result = await tx.execute<{ id: string }>(
          sql`SELECT sis.record_accommodation(${ticketId}::uuid, ${body.accommodationType},
                                              ${dekId}::uuid, ${details},
                                              ${body.validTo ?? null}::timestamptz,
                                              ${getCorrelationId() ?? null}::uuid)::text AS id`,
        );
        const id = result.rows[0]?.id;
        if (id === undefined) throw new NotFoundException();
        return {
          result: { statusCode: 201, resourceType: 'sis.accommodation', resourceId: id },
          value: id,
        };
      },
      { keySchema: 'sis' },
    ),
  );
  const id = outcome.result.resourceId;
  if (id === null) throw new NotFoundException();
  return { outcome, id };
}
