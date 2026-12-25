import { UnprocessableEntityException } from '@nestjs/common';
import type { LetterQueuePage, OwnLetter } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  decodeIdCursor,
  encodeIdCursor,
  withTransactionContext,
  type Database,
} from '../../../../platform/index.js';
import { civil, iso, mapped, registrarContext, type LetterCaller } from './letter-access.js';

// The registrar's queue of enrolment letters (Milestone 1 task 58; SRS
// CMS-SIS-06), split from letters-registrar.ts (size rule SIZE-1).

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
