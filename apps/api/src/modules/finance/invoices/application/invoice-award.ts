import { readAuthorizationRecognition } from '../../../compliance/index.js';
import { listBillingEnrollments } from '../../../sis/index.js';
import type { Database } from '../../../../platform/index.js';
import { financeContext, type FinanceCaller } from '../../shared/application/finance-access.js';

// The award text an invoice records at issue (Milestone 2 task 7; owner
// decision 2026-12-21 on PR #55: invoices carry "the program enrollment
// reference and a copy of the award text taken at issue (with its
// disclosure id)"; HEF-03). The student's enrollments come from sis and
// each one's program authorization from compliance, every read in a
// transaction of its own and the caller's scope (D9). The first enrollment
// whose authorization covers the invoice's program wins (sis orders active
// ones first, then the latest started). Checkout then accepts only that
// disclosure (finance.match_checkout_award()).

/** The award text recorded on an invoice at issue. */
export interface InvoiceAward {
  readonly programEnrollmentId: string;
  /** The program authorization whose text the student is shown (HEF-03). */
  readonly disclosureId: string;
  readonly awardingBody: string;
  readonly recognitionNotes: string;
}

/** Who is billed, by which book, from whose fees, for which program. */
export interface InvoiceAwardQuery {
  readonly bookTenantId: string;
  readonly personId: string;
  readonly feeTenantId: string;
  /** The fee schedule's program; null for fees that lead to no award. */
  readonly programId: string | null;
}

/**
 * The award text of the student's enrollment in the invoice's program, or
 * null: an invoice priced from a schedule without a program, or a student
 * with no enrollment of it in the book's view. On a franchise book such an
 * invoice records none and checkout keeps the program check of task 31; on
 * the HQ book a program invoice without one is refused (invoices.ts).
 */
export async function resolveInvoiceAward(
  db: Database,
  caller: FinanceCaller,
  query: InvoiceAwardQuery,
): Promise<InvoiceAward | null> {
  if (query.programId === null) return null;
  const context = financeContext(caller);
  const enrollments = await listBillingEnrollments(
    db,
    context,
    query.personId,
    query.bookTenantId,
    query.feeTenantId,
  );
  for (const enrollment of enrollments) {
    const recognition = await readAuthorizationRecognition(
      db,
      context,
      enrollment.programAuthorizationId,
    );
    if (recognition?.programId === query.programId) {
      return {
        programEnrollmentId: enrollment.id,
        disclosureId: enrollment.programAuthorizationId,
        awardingBody: recognition.awardingBody,
        recognitionNotes: recognition.recognitionNotes,
      };
    }
  }
  return null;
}
