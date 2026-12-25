import { NotFoundException } from '@nestjs/common';
import type {
  CheckoutDisclosure,
  StudentInvoice,
  StudentInvoiceList,
  StudentInvoiceSummary,
  StudentPaymentList,
  StudentPaymentPlan,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { FINANCE_READ_TIMEOUT_MS } from '../../shared/application/finance-access.js';
import { readAuthorizationRecognition } from '../../../compliance/index.js';
import { listOwnEnrollmentAuthorizations } from '../../../sis/index.js';
import {
  installmentStates,
  invoiceState,
  type PlanInstallment,
} from '../domain/installment-states.js';

// A student's own fee reads (follow-up of Milestone 1 tasks 18 and 31 and
// Milestone 2 task 7; CMS-FIN-01, CMS-FIN-02, HEF-03). A student has no
// tenant scope on the book that bills them, so every read goes through the
// definers of fn_finance_payments, which see only invoices billed to, and
// payments made by, the signed-in person (as the checkout of task 31).
// Balances and states are computed here from the server's amounts; "today"
// is the server's UTC date, since a student may be billed by several books.

/** The signed-in student. */
export interface FeeReader {
  readonly personId: string;
}

interface InvoiceRow extends Record<string, unknown> {
  invoice_id: string;
  description: string;
  installments: { dueOn: string; amountMinor: string }[];
  invoice_number: string;
  currency: string;
  issued_on: string;
  due_on: string;
  total_minor: string;
  credited_minor: string;
  paid_minor: string;
}

interface InvoiceDetailRow extends InvoiceRow {
  lines: { lineNo: number; feeKind: string; description: string; amountMinor: string }[];
  program_id: string | null;
  award_disclosure_id: string | null;
  award_awarding_body: string | null;
  award_recognition_notes: string | null;
}

const INVOICE_COLUMNS = sql`p.invoice_id::text, p.invoice_number, p.description, p.currency, p.issued_on::text,
  p.due_on::text, p.total_minor::text, p.credited_minor::text, p.paid_minor::text,
  p.installments`;

function readerContext(reader: FeeReader): TransactionContext {
  return { tenantIds: [], personId: reader.personId, scopeAll: false };
}

function read<T>(db: Database, reader: FeeReader, work: (tx: ContextTransaction) => Promise<T>) {
  return withTransactionContext(db, readerContext(reader), work, {
    statementTimeoutMs: FINANCE_READ_TIMEOUT_MS,
  });
}

function today(now: () => Date): string {
  return now().toISOString().slice(0, 10);
}

/** The plan of an invoice: its installments, or its total on its due date. */
function planOf(row: InvoiceRow): PlanInstallment[] {
  if (row.installments.length > 0) {
    return row.installments.map((item) => ({
      dueOn: item.dueOn,
      amountMinor: BigInt(item.amountMinor),
    }));
  }
  return [{ dueOn: row.due_on, amountMinor: BigInt(row.total_minor) }];
}

function summaryOf(row: InvoiceRow, on: string): StudentInvoiceSummary {
  const settlement = {
    creditedMinor: BigInt(row.credited_minor),
    paidMinor: BigInt(row.paid_minor),
  };
  const balance = BigInt(row.total_minor) - settlement.creditedMinor - settlement.paidMinor;
  return {
    id: row.invoice_id,
    invoiceNumber: row.invoice_number,
    description: row.description,
    currency: row.currency,
    issuedOn: row.issued_on,
    dueOn: row.due_on,
    totalMinor: row.total_minor,
    creditedMinor: row.credited_minor,
    paidMinor: row.paid_minor,
    balanceMinor: (balance > 0n ? balance : 0n).toString(),
    state: invoiceState(planOf(row), settlement, on),
    payable: balance > 0n,
  };
}

async function detailRow(db: Database, reader: FeeReader, invoiceId: string) {
  const row = await read(db, reader, async (tx) => {
    const result = await tx.execute<InvoiceDetailRow>(
      sql`SELECT ${INVOICE_COLUMNS}, p.lines, p.program_id::text, p.award_disclosure_id::text,
                 p.award_awarding_body, p.award_recognition_notes
            FROM finance.payer_invoice(${invoiceId}::uuid) p`,
    );
    return result.rows[0];
  });
  // Never says whether another person's invoice exists (TEN-01).
  if (row === undefined) throw new NotFoundException();
  return row;
}

/** The student's issued invoices, newest first. */
export async function listOwnInvoices(
  db: Database,
  reader: FeeReader,
  now: () => Date = () => new Date(),
): Promise<StudentInvoiceList> {
  const rows = await read(db, reader, async (tx) => {
    const result = await tx.execute<InvoiceRow>(
      sql`SELECT ${INVOICE_COLUMNS} FROM finance.payer_invoices() p`,
    );
    return result.rows;
  });
  const on = today(now);
  return { items: rows.map((row) => summaryOf(row, on)) };
}

/** One of the student's issued invoices with its lines and installments (404 otherwise). */
export async function readOwnInvoice(
  db: Database,
  reader: FeeReader,
  invoiceId: string,
  now: () => Date = () => new Date(),
): Promise<StudentInvoice> {
  const row = await detailRow(db, reader, invoiceId);
  const on = today(now);
  const settlement = {
    creditedMinor: BigInt(row.credited_minor),
    paidMinor: BigInt(row.paid_minor),
  };
  return {
    ...summaryOf(row, on),
    lines: row.lines.map((line) => ({ ...line })),
    installments: installmentStates(planOf(row), settlement, on).map((item) => ({
      dueOn: item.dueOn,
      amountMinor: item.amountMinor.toString(),
      state: item.state,
    })),
  };
}

/**
 * The award text of the student's own enrollment in the invoice's program
 * (any of their enrollments for an invoice without a program), for an
 * invoice that recorded none at issue: each read in its own
 * transaction (D9), sis in the student's self scope.
 */
async function enrollmentAward(
  db: Database,
  reader: FeeReader,
  programId: string | null,
): Promise<CheckoutDisclosure['award']> {
  const context = readerContext(reader);
  for (const authorizationId of await listOwnEnrollmentAuthorizations(db, context)) {
    const recognition = await readAuthorizationRecognition(db, context, authorizationId);
    // An invoice without a program accepts any signed authorization at
    // checkout (task 31): the student's own first one is shown.
    if (recognition !== undefined && (programId === null || recognition.programId === programId)) {
      return {
        disclosureId: authorizationId,
        awardingBody: recognition.awardingBody,
        recognitionNotes: recognition.recognitionNotes,
        source: 'enrollment',
      };
    }
  }
  return null;
}

/**
 * The balance and the award text the student confirms before paying: the
 * text recorded on the invoice at issue (HEF-03), or, when none was
 * recorded, that of their own enrollment in the invoice's program (or
 * their first enrollment for an invoice without a program), which
 * the checkout accepts, so an issued invoice stays payable (FINF-07).
 */
export async function readCheckoutDisclosure(
  db: Database,
  reader: FeeReader,
  invoiceId: string,
): Promise<CheckoutDisclosure> {
  const row = await detailRow(db, reader, invoiceId);
  const balance = BigInt(row.total_minor) - BigInt(row.credited_minor) - BigInt(row.paid_minor);
  const recorded =
    row.award_disclosure_id === null ||
    row.award_awarding_body === null ||
    row.award_recognition_notes === null
      ? null
      : {
          disclosureId: row.award_disclosure_id,
          awardingBody: row.award_awarding_body,
          recognitionNotes: row.award_recognition_notes,
          source: 'invoice' as const,
        };
  return {
    invoiceId: row.invoice_id,
    amountMinor: (balance > 0n ? balance : 0n).toString(),
    currency: row.currency,
    award: recorded ?? (await enrollmentAward(db, reader, row.program_id)),
  };
}

/** The installment plans of the student's open invoices that have one (one read). */
export async function readOwnPaymentPlan(
  db: Database,
  reader: FeeReader,
  now: () => Date = () => new Date(),
): Promise<StudentPaymentPlan> {
  const rows = await read(db, reader, async (tx) => {
    const result = await tx.execute<{
      invoice_id: string;
      invoice_number: string;
      currency: string;
      total_minor: string;
      credited_minor: string;
      paid_minor: string;
      installments: { dueOn: string; amountMinor: string }[];
    }>(
      sql`SELECT p.invoice_id::text, p.invoice_number, p.currency, p.total_minor::text,
                 p.credited_minor::text, p.paid_minor::text, p.installments
            FROM finance.payer_plans() p`,
    );
    return result.rows;
  });
  const on = today(now);
  return {
    plans: rows.map((row) => ({
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      currency: row.currency,
      totalMinor: row.total_minor,
      instalments: installmentStates(
        row.installments.map((item) => ({
          dueOn: item.dueOn,
          amountMinor: BigInt(item.amountMinor),
        })),
        { creditedMinor: BigInt(row.credited_minor), paidMinor: BigInt(row.paid_minor) },
        on,
      ).map((item) => ({
        dueOn: item.dueOn,
        amountMinor: item.amountMinor.toString(),
        state: item.state,
      })),
    })),
  };
}

/** The student's payments and succeeded refunds, newest first (a refund negative). */
export async function listOwnPayments(
  db: Database,
  reader: FeeReader,
): Promise<StudentPaymentList> {
  const rows = await read(db, reader, async (tx) => {
    const result = await tx.execute<{
      entry_id: string;
      kind: 'payment' | 'refund';
      invoice_number: string | null;
      received_on: string;
      amount_minor: string;
      currency: string;
      state: 'paid' | 'pending' | 'refunded';
    }>(
      sql`SELECT p.entry_id::text, p.kind, p.invoice_number, p.received_on::text, p.amount_minor::text, p.currency,
                 p.state
            FROM finance.payer_payments() p`,
    );
    return result.rows;
  });
  return {
    items: rows.map((row) => ({
      id: row.entry_id,
      kind: row.kind,
      invoiceNumber: row.invoice_number,
      receivedOn: row.received_on,
      amountMinor: row.amount_minor,
      currency: row.currency,
      state: row.state,
    })),
  };
}
