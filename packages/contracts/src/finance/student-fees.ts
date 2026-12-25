import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';

// A student's own fee reads (follow-up of Milestone 1 tasks 18 and 31 and
// Milestone 2 task 7; CMS-FIN-01, CMS-FIN-02, HEF-03): the issued invoices
// billed to the signed-in student, one with its lines and installments,
// the award text recorded on it at issue, the payment plans and the payment
// history. Every amount, balance and state is computed by the server; money
// is minor units as a string of digits plus a currency code.

const UUID = z.uuid();
const DateSchema = z.iso.date();

/**
 * Where an invoice stands for the student; `credited`: settled by credit
 * notes alone, nothing paid (for example a withdrawal).
 */
export const StudentInvoiceStateSchema = z.enum(['open', 'overdue', 'paid', 'credited']);
/** Where one installment stands: settled, the next one due, past its date, or later. */
export const InstallmentStateSchema = z.enum(['paid', 'due', 'overdue', 'later']);

/** One of the student's issued invoices in a list. */
export const StudentInvoiceSummarySchema = z.strictObject({
  id: UUID,
  invoiceNumber: z.string(),
  /** The invoice's first line, as the student was billed (a short text, no personal data). */
  description: z.string(),
  currency: CurrencyCodeSchema,
  issuedOn: DateSchema,
  dueOn: DateSchema,
  totalMinor: MinorUnitsSchema,
  creditedMinor: MinorUnitsSchema,
  paidMinor: MinorUnitsSchema,
  balanceMinor: MinorUnitsSchema,
  state: StudentInvoiceStateSchema,
  /** Something is left to pay (an issued invoice is always payable, FINF-07). */
  payable: z.boolean(),
});

/** One installment of an invoice with its state today. */
export const StudentInstallmentSchema = z.strictObject({
  dueOn: DateSchema,
  amountMinor: MinorUnitsSchema,
  state: InstallmentStateSchema,
});

/** One of the student's issued invoices with its lines and installments. */
export const StudentInvoiceSchema = StudentInvoiceSummarySchema.extend({
  lines: z.array(
    z.strictObject({
      lineNo: z.int(),
      feeKind: z.string(),
      description: z.string(),
      amountMinor: MinorUnitsSchema,
    }),
  ),
  installments: z.array(StudentInstallmentSchema),
});

/** The student's issued invoices, newest first (at most 200). */
export const StudentInvoiceListSchema = z.strictObject({
  items: z.array(StudentInvoiceSummarySchema),
});

/**
 * What the student confirms before paying: the balance and the award text
 * recorded on the invoice at issue, word for word (HEF-03; owner decision
 * 2026-12-21), or, when none was recorded, the text of the student's own
 * enrollment authorization that checkout accepts; null when none of the
 * student's enrollments covers the invoice's program, or the student has
 * none.
 */
export const CheckoutDisclosureSchema = z.strictObject({
  invoiceId: UUID,
  amountMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
  award: z
    .strictObject({
      disclosureId: UUID,
      awardingBody: z.string(),
      recognitionNotes: z.string(),
      /**
       * `invoice`: the text recorded on the invoice at issue (task 7);
       * `enrollment`: no text was recorded, so the authorization of the
       * student's own enrollment in the invoice's program (or, for an invoice
       * without a program, their first enrollment), which the checkout
       * accepts (an issued invoice is always payable, FINF-07).
       */
      source: z.enum(['invoice', 'enrollment']),
    })
    .nullable(),
});

/** The installment plans of the student's open invoices that have one. */
export const StudentPaymentPlanSchema = z.strictObject({
  plans: z.array(
    z.strictObject({
      invoiceId: UUID,
      invoiceNumber: z.string(),
      currency: CurrencyCodeSchema,
      totalMinor: MinorUnitsSchema,
      instalments: z.array(StudentInstallmentSchema),
    }),
  ),
});

/** The student's payments and refunds, newest first (a refund is negative). */
export const StudentPaymentListSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: UUID,
      kind: z.enum(['payment', 'refund']),
      /** The number of the invoice it paid or refunded, when known. */
      invoiceNumber: z.string().nullable(),
      receivedOn: DateSchema,
      amountMinor: MinorUnitsSchema,
      currency: CurrencyCodeSchema,
      state: z.enum(['paid', 'pending', 'refunded']),
    }),
  ),
});

/** Where an invoice stands. */
export type StudentInvoiceState = z.infer<typeof StudentInvoiceStateSchema>;
/** Where an installment stands. */
export type InstallmentState = z.infer<typeof InstallmentStateSchema>;
/** One invoice in a list. */
export type StudentInvoiceSummary = z.infer<typeof StudentInvoiceSummarySchema>;
/** One installment with its state. */
export type StudentInstallment = z.infer<typeof StudentInstallmentSchema>;
/** One invoice with lines and installments. */
export type StudentInvoice = z.infer<typeof StudentInvoiceSchema>;
/** The student's invoices. */
export type StudentInvoiceList = z.infer<typeof StudentInvoiceListSchema>;
/** The disclosure before paying. */
export type CheckoutDisclosure = z.infer<typeof CheckoutDisclosureSchema>;
/** The payment plans. */
export type StudentPaymentPlan = z.infer<typeof StudentPaymentPlanSchema>;
/** The payment history. */
export type StudentPaymentList = z.infer<typeof StudentPaymentListSchema>;
