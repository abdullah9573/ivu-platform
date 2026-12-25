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
//   with a student record and an active program enrollment; when it bills
//   a franchise's local tuition, only a student who enrolled through that
//   franchise (Milestone 2 task 7; decision log 2026-12-26, task 28b item
//   2: refunds then follow that franchise's rules).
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
 * HQ book, a student record with an active program enrollment, made
 * through `feeTenantId` when that is a franchise (its local tuition). Read
 * in the caller's scope in its own transaction.
 */
export function isBillableStudent(
  db: Database,
  context: TransactionContext,
  personId: string,
  bookTenantId: string,
  feeTenantId: string = bookTenantId,
): Promise<boolean> {
  const via = feeTenantId === HQ_TENANT_ID ? null : feeTenantId;
  return withTransactionContext(db, context, async (tx) => {
    const result =
      bookTenantId === HQ_TENANT_ID
        ? await tx.execute<{ found: boolean }>(
            sql`SELECT EXISTS (
                  SELECT 1 FROM sis.program_enrollments e
                   WHERE e.student_id = ${personId}::uuid AND e.status = 'active'
                     AND (${via}::uuid IS NULL
                          OR e.enrolled_via_tenant_id = ${via}::uuid)) AS found`,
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

/** A program enrollment a book may bill against, for its award text. */
export interface BillingEnrollment {
  readonly id: string;
  readonly programAuthorizationId: string;
}

/**
 * The student's program enrollments that `bookTenantId` bills against, in
 * the caller's scope (its own transaction, D9), active ones first, then the
 * latest started: for the HQ book all of the student's enrollments in any
 * status (so a resit or graduation fee of a completed program still finds
 * its enrollment; billing itself still needs an active enrollment,
 * isBillableStudent()), only those through `feeTenantId` when the HQ book
 * bills a franchise's local tuition; for a franchise book only those made
 * through it, in any status (a withdrawn student is still billed while the link is
 * current, task 28b). The book, never the caller's other tenants, decides
 * which enrollment counts (task 7 reviews, TEN-01). Finance matches them to an invoice's program through compliance
 * (Milestone 2 task 7).
 */
export function listBillingEnrollments(
  db: Database,
  context: TransactionContext,
  personId: string,
  bookTenantId: string,
  feeTenantId: string = bookTenantId,
): Promise<BillingEnrollment[]> {
  const hqBook = bookTenantId === HQ_TENANT_ID;
  const via = !hqBook ? bookTenantId : feeTenantId !== HQ_TENANT_ID ? feeTenantId : null;
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ id: string; program_authorization_id: string }>(
      sql`SELECT e.id::text, e.program_authorization_id::text
            FROM sis.program_enrollments e
           WHERE e.student_id = ${personId}::uuid
             AND (${via}::uuid IS NULL OR e.enrolled_via_tenant_id = ${via}::uuid)
           ORDER BY (e.status = 'active') DESC, e.started_on DESC, e.id
           LIMIT 20`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      programAuthorizationId: row.program_authorization_id,
    }));
  });
}

/**
 * The program authorizations of the signed-in student's own enrollments
 * (any status, active first, then the latest started), read in the
 * student's self scope (the academic policy shows a person their own
 * enrollments). Finance shows the student the award text of the one that
 * covers an invoice's program when the invoice recorded none (student fee
 * reads; FINF-07: an issued invoice is always payable).
 */
export function listOwnEnrollmentAuthorizations(
  db: Database,
  context: TransactionContext,
): Promise<string[]> {
  if (context.personId === null) return Promise.resolve([]);
  const personId = context.personId;
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ program_authorization_id: string }>(
      sql`SELECT e.program_authorization_id::text
            FROM sis.program_enrollments e
           WHERE e.student_id = ${personId}::uuid
           ORDER BY (e.status = 'active') DESC, e.started_on DESC, e.id
           LIMIT 20`,
    );
    return result.rows.map((row) => row.program_authorization_id);
  });
}
