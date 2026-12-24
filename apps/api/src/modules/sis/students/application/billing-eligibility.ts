import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';

// Whether a book may bill a person (Milestone 1 task 28b; owner decision
// 2026-12-24, decision log 2026-12-25 and 2026-12-26; Q-8; database design
// D4, D9). Finance asks before it drafts or issues an invoice and before it
// records a student award, each time in a transaction of its own (D9),
// never by querying sis itself.
//
// - A franchise book bills only a student linked to that franchise now as
//   its delivering, successor or teach-out franchise
//   (`sis.student_tenant_links`; an exam or support centre link does not
//   make the student the centre's to bill).
// - The HQ book, where HQ collects pilot tuition (Q-8), bills only a person
//   with a student record and an active program enrollment.
//
// The read runs in the caller's own tenant scope, so the academic policies
// decide what it may see: a student linked to another franchise, a person
// without a record and an unknown id all answer false alike (TEN-01: the
// answer never says which). Errors are thrown, never read as true (fail
// closed).

/** Link reasons that make a franchise the one that bills the student. */
export const BILLING_LINK_REASONS = ['delivering', 'successor', 'teach_out'] as const;

/**
 * True when the book `bookTenantId` may bill `personId`: a current
 * delivering, successor or teach-out link to a franchise book, or, for the
 * HQ book, a student record with an active program enrollment. Read in the
 * caller's scope in its own transaction.
 */
export function isBillableStudent(
  db: Database,
  context: TransactionContext,
  personId: string,
  bookTenantId: string,
): Promise<boolean> {
  return withTransactionContext(db, context, async (tx) => {
    const result =
      bookTenantId === HQ_TENANT_ID
        ? await tx.execute<{ found: boolean }>(
            sql`SELECT EXISTS (
                  SELECT 1 FROM sis.program_enrollments e
                   WHERE e.student_id = ${personId}::uuid AND e.status = 'active') AS found`,
          )
        : await tx.execute<{ found: boolean }>(
            sql`SELECT EXISTS (
                  SELECT 1 FROM sis.student_tenant_links l
                   WHERE l.student_id = ${personId}::uuid
                     AND l.tenant_id = ${bookTenantId}::uuid
                     AND l.reason = ANY (${`{${BILLING_LINK_REASONS.join(',')}}`}::text[])
                     AND l.valid_from <= pg_catalog.now()
                     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())) AS found`,
          );
    return result.rows[0]?.found === true;
  });
}
