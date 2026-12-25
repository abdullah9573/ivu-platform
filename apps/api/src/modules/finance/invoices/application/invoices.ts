import type {
  DraftInvoiceRequest,
  Invoice,
  InvoiceSummary,
  ListInvoicesQuery,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  type Database,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { BillingError } from '../../billing/domain/billing-error.js';
import {
  auditFinanceWrite,
  financeProblem,
  financeRead,
  financeWrite,
  notFound,
  refusalsMapped,
  resourceIdOf,
  type FinanceCaller,
  type FinanceWriteRequest,
} from '../../shared/application/finance-access.js';
import { requireIssueDate } from '../domain/issue-date.js';
import {
  requireBillableDeposit,
  type DepositFactsReader,
} from '../../shared/application/billed-deposit.js';
import { requireBillableStudent } from '../../shared/application/billed-student.js';
import { ensureBillingAccounts } from './billing-accounts.js';
import { resolveInvoiceAward, type InvoiceAward } from './invoice-award.js';
import { encryptBillTo, insertDraftHeader, insertDraftLine } from './invoice-draft-steps.js';
import {
  finishIssue,
  insertInstallments,
  insertIssueTaxes,
  issueAmounts,
  lockDraft,
  postInvoiceEntry,
  type DraftRow,
} from './invoice-issue-steps.js';
import { INVOICE_COLUMNS, readInvoiceIn, toSummary, type InvoiceRow } from './invoice-reads.js';

// Invoices (Milestone 1 task 18; database design D5, D6, D13; data model
// 2.11; CMS-FIN-01, FINF-01, FINF-03). A draft is priced from an approved
// fee version: each line copies its fee item (the price snapshot) and
// takes off an approved award; the bill-to details are encrypted under the
// book's finance key. Issuing it, in one transaction: the tax rows from the
// rate versions in force on the issue date with their rounding rule, the
// installments of its plan, the posting (Dr student receivable / Cr
// deferred tuition revenue, fee revenue and tax payable), the gap-free
// number, and the status. After that nothing changes: the guard refuses
// every edit, and corrections are credit notes. The total is never stored;
// it is derived from the lines and taxes.

/** Reads one invoice of the book. */
export async function readInvoice(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  invoiceId: string,
): Promise<Invoice> {
  const invoice = await financeRead(db, caller, (tx) => readInvoiceIn(tx, tenantId, invoiceId));
  if (invoice === undefined) throw notFound();
  return invoice;
}

/** One page of the book's invoices, in id order. */
export function listInvoices(
  db: Database,
  caller: FinanceCaller,
  tenantId: string,
  query: ListInvoicesQuery & { readonly afterId?: string },
): Promise<InvoiceSummary[]> {
  return financeRead(db, caller, async (tx) => {
    const result = await tx.execute<InvoiceRow>(
      sql`SELECT ${INVOICE_COLUMNS} FROM finance.invoices i
           WHERE i.tenant_id = ${tenantId}::uuid
             AND (${query.studentPersonId ?? null}::uuid IS NULL
                  OR i.bill_to_person_id = ${query.studentPersonId ?? null}::uuid)
             AND (${query.status ?? null}::text IS NULL OR i.status = ${query.status ?? null})
             AND (${query.afterId ?? null}::uuid IS NULL OR i.id > ${query.afterId ?? null}::uuid)
           ORDER BY i.id LIMIT ${query.limit + 1}`,
    );
    return result.rows.map(toSummary);
  });
}

/** A drafted, issued, cancelled or replayed invoice. */
export interface InvoiceOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly invoice: Invoice;
}

async function reread(
  db: Database,
  request: FinanceWriteRequest,
  outcome: IdempotentOutcome<unknown>,
): Promise<InvoiceOutcome> {
  return {
    outcome,
    invoice: await readInvoice(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/**
 * Drafts an invoice from an approved fee version (CMS-FIN-01). The bill-to
 * details are encrypted before the transaction under the book's finance
 * key; the lines copy their fee items and take off their awards (the
 * database checks both again).
 */
export async function draftInvoice(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: FinanceWriteRequest,
  body: DraftInvoiceRequest,
  readFacts: DepositFactsReader | null = null,
): Promise<InvoiceOutcome> {
  // The book bills only its own students (task 28b), asked of sis before
  // anything is written; an applicant only by a deposit invoice (Milestone
  // 2 task 5), asked of admissions.
  await refusalsMapped(() =>
    body.depositConditionId === undefined
      ? requireBillableStudent(
          db,
          request,
          body.studentPersonId,
          body.feeTenantId,
          'finance.invoice.draft',
        )
      : requireBillableDeposit(
          db,
          request,
          {
            personId: body.studentPersonId,
            conditionId: body.depositConditionId,
            feeScheduleVersionId: body.feeScheduleVersionId,
            feeItemIds: body.lines.map((line) => line.feeItemId),
          },
          'finance.invoice.draft',
          readFacts,
        ),
  );
  // The book key and the ciphertext come before the business transaction:
  // the key store is not part of it.
  const billTo = await refusalsMapped(() => encryptBillTo(db, keyStore, request, body.billTo));
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'finance.invoice' },
    async (tx) => {
      const invoiceId = await insertDraftHeader(tx, request, body, billTo);
      let lineNo = 0;
      for (const line of body.lines) {
        lineNo += 1;
        await insertDraftLine(tx, request, body, invoiceId, lineNo, line);
      }
      await auditFinanceWrite(tx, request, {
        action: 'finance.invoice.drafted',
        targetType: 'finance.invoice',
        targetId: invoiceId,
        subjectPersonId: body.studentPersonId,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

/** What prepareIssue() reads of a draft. */
interface PreparedDraft extends Pick<DraftRow, 'status' | 'bill_to_person_id' | 'currency'> {
  fee_tenant_id: string;
  program_id: string | null;
  deposit_condition_id: string | null;
  fee_schedule_version_id: string;
  fee_item_ids: string[];
}

/** The billed-person check of a draft at issue: a student, or a deposit's applicant. */
function requireBillableAtIssue(
  db: Database,
  request: FinanceWriteRequest,
  draft: PreparedDraft,
  readFacts: DepositFactsReader | null,
): Promise<void> {
  if (draft.deposit_condition_id === null) {
    return requireBillableStudent(
      db,
      request,
      draft.bill_to_person_id,
      draft.fee_tenant_id,
      'finance.invoice.issue',
    );
  }
  return requireBillableDeposit(
    db,
    request,
    {
      personId: draft.bill_to_person_id,
      conditionId: draft.deposit_condition_id,
      feeScheduleVersionId: draft.fee_schedule_version_id,
      feeItemIds: draft.fee_item_ids,
    },
    'finance.invoice.issue',
    readFacts,
  );
}

/**
 * Checks a draft before its issue transaction: still the book's student,
 * and the billing accounts exist (billing-accounts.ts); answers the award
 * text the invoice records (invoice-award.ts, Milestone 2 task 7). An
 * invoice that is no longer a draft goes on to the transaction, which
 * refuses it.
 */
async function prepareIssue(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
  readFacts: DepositFactsReader | null,
): Promise<InvoiceAward | null> {
  const draft = await financeRead(db, request.caller, async (tx) => {
    const result = await tx.execute<PreparedDraft>(
      sql`SELECT i.status, i.bill_to_person_id::text, i.currency, i.fee_tenant_id::text,
                 s.program_id::text, i.deposit_condition_id::text,
                 i.fee_schedule_version_id::text,
                 ARRAY(SELECT l.fee_item_id::text FROM finance.invoice_lines l
                        WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id
                        ORDER BY l.line_no) AS fee_item_ids
            FROM finance.invoices i
            JOIN finance.fee_schedule_versions v
              ON v.tenant_id = i.fee_tenant_id AND v.id = i.fee_schedule_version_id
            JOIN finance.fee_schedules s
              ON s.tenant_id = v.tenant_id AND s.id = v.fee_schedule_id
           WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid`,
    );
    return result.rows[0];
  });
  if (draft === undefined) throw notFound();
  if (draft.status !== 'draft') return null;
  // Still the book's student at issue (a link may have closed since the
  // draft, task 28b), through the fee owner on the HQ book (task 7); or
  // still a billable deposit (Milestone 2 task 5).
  await refusalsMapped(() => requireBillableAtIssue(db, request, draft, readFacts));
  await refusalsMapped(() =>
    ensureBillingAccounts(
      db,
      request.caller,
      request.tenantId,
      draft.bill_to_person_id,
      draft.currency,
    ),
  );
  const award = await refusalsMapped(() =>
    resolveInvoiceAward(db, request.caller, {
      bookTenantId: request.tenantId,
      personId: draft.bill_to_person_id,
      feeTenantId: draft.fee_tenant_id,
      programId: draft.program_id,
    }),
  );
  // On the HQ book the student always has an active enrollment (task 28b),
  // so a program invoice without one of that program is a mistake: refused
  // rather than issued without its award text (owner decision on PR #164,
  // 2026-12-25). Franchise books keep the fallback for successor and
  // teach-out students, who bill without an enrollment through the book.
  if (request.tenantId === HQ_TENANT_ID && draft.program_id !== null && award === null) {
    throw financeProblem(new BillingError('finance.invoice_enrollment_missing'));
  }
  return award;
}

/**
 * Issues a draft on `issuedOn` (the book's date: the server's UTC date,
 * give or take one day for the book's time zone). Everything happens in one
 * transaction; the database checks the result before it commits.
 */
export async function issueInvoice(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
  issuedOn: string,
  now: () => Date,
  readFacts: DepositFactsReader | null = null,
): Promise<InvoiceOutcome> {
  await refusalsMapped(async () => requireIssueDate(issuedOn, now()));
  // The accounts exist before the posting transaction (billing-accounts.ts).
  const award = await prepareIssue(db, request, invoiceId, readFacts);
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.invoice' },
    async (tx) => {
      const { invoice, lines } = await lockDraft(tx, request, invoiceId);
      const taxes = await insertIssueTaxes(tx, request, invoiceId, lines, issuedOn);
      const amounts = issueAmounts(lines, taxes);
      const dueOn = await insertInstallments(
        tx,
        request,
        invoiceId,
        invoice,
        amounts.total,
        issuedOn,
      );
      const journalEntryId = await postInvoiceEntry(
        tx,
        request,
        invoiceId,
        invoice,
        amounts,
        issuedOn,
      );
      await finishIssue(tx, request, invoiceId, invoice, {
        issuedOn,
        dueOn,
        rounding: taxes[0],
        journalEntryId,
        award,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}

/** Cancels a draft (never an issued invoice: that takes a credit note). */
export async function cancelInvoice(
  db: Database,
  request: FinanceWriteRequest,
  invoiceId: string,
): Promise<InvoiceOutcome> {
  const outcome = await financeWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'finance.invoice' },
    async (tx) => {
      const updated = await tx.execute<{ person: string }>(
        sql`UPDATE finance.invoices i SET status = 'cancelled'
             WHERE i.tenant_id = ${request.tenantId}::uuid AND i.id = ${invoiceId}::uuid
            RETURNING i.bill_to_person_id::text AS person`,
      );
      const person = updated.rows[0]?.person;
      if (person === undefined) throw notFound();
      await auditFinanceWrite(tx, request, {
        action: 'finance.invoice.cancelled',
        targetType: 'finance.invoice',
        targetId: invoiceId,
        subjectPersonId: person,
      });
      return { id: invoiceId, value: undefined };
    },
  );
  return reread(db, request, outcome);
}
