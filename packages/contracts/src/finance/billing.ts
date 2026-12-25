import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Fee schedules, student awards, invoices and credit notes (Milestone 1
// task 18; database design D5, D6, D13, D16; data model 2.11; CMS-FIN-01,
// FINF-01, FINF-03, FINF-05; DM-2). Every route is under the book in the
// path (`/v1/tenants/{tenantId}/...`, TEN-01). Amounts are minor units as
// strings of digits (common/money.ts) in the currency of their document;
// ratios are integer basis points (10,000 = 100 %). Approvals come from a
// second person (the database refuses the requester) after a fresh step-up
// sign-in. Bill-to details are written once, encrypted, and never returned.

const UUID = z.uuid();
const CODE = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/, 'a lower-case code');
/**
 * Why a fee version, award or credit note is rejected: fixed codes only,
 * never free text, because reasons reach the audit log (SEC-07).
 */
export const RejectReasonSchema = z.enum([
  'incomplete',
  'incorrect_amount',
  'not_eligible',
  'duplicate',
  'policy',
  'other',
]);
/** Why an award is requested (fixed codes, SEC-07). */
export const AwardReasonSchema = z.enum([
  'merit',
  'need',
  'sibling',
  'staff',
  'partner',
  'policy',
  'other',
]);
/** Why a credit note is requested (fixed codes, SEC-07). */
export const CreditReasonSchema = z.enum([
  'withdrawal',
  'billing_error',
  'duplicate',
  'fee_change',
  'goodwill',
  'other',
]);
/** One line of text without control characters. */
function text(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u, 'no control characters');
}
/** A positive amount of minor units (no zero, no minus). */
const PositiveMinorUnitsSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,14}$/, 'a positive integer number of minor units, as a string');

/** Fee kinds (data model 2.11). */
export const FeeKindSchema = z.enum([
  'tuition',
  'application',
  'royalty',
  'marketing',
  'service',
  'initial',
  'renewal',
  'per_student',
  /**
   * An intake's deposit (Milestone 2 task 5, Q-8): an HQ default item that
   * names its intake; when HQ's approved version in force holds one, the
   * intake's offers carry the `deposit` condition.
   */
  'deposit',
]);

/** Path of the routes of a book. */
export const BillingTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of the routes on one fee schedule. */
export const FeeScheduleParamsSchema = z.strictObject({ tenantId: UUID, scheduleId: UUID });
/** Path of the routes on one fee schedule version. */
export const FeeVersionParamsSchema = z.strictObject({ tenantId: UUID, versionId: UUID });
/** Path of the routes on one student award. */
export const StudentAwardParamsSchema = z.strictObject({ tenantId: UUID, awardId: UUID });
/** Path of the routes on one invoice. */
export const InvoiceParamsSchema = z.strictObject({ tenantId: UUID, invoiceId: UUID });
/** Path of the routes on one credit note. */
export const CreditNoteParamsSchema = z.strictObject({ tenantId: UUID, creditNoteId: UUID });

// ---------------------------------------------------------------------------
// Fee schedules
// ---------------------------------------------------------------------------

/** Body of POST .../fee-schedules. */
export const CreateFeeScheduleRequestSchema = z.strictObject({
  code: CODE,
  name: text(200),
  /** The program the fees are for (loose reference), or none. */
  programId: UUID.optional(),
});

/** A fee schedule: the HQ default or a franchise's local tuition (DM-2). */
export const FeeScheduleSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  code: z.string(),
  name: z.string(),
  scope: z.enum(['hq_default', 'local']),
  programId: UUID.nullable(),
  createdAt: z.iso.datetime(),
});

/** Query of GET .../fee-schedules. */
export const ListFeeSchedulesQuerySchema = PageQuerySchema;
/** A page of fee schedules. */
export const FeeSchedulePageSchema = pageSchema(FeeScheduleSchema);

/** One fee item of a new version. */
export const FeeItemInputSchema = z.strictObject({
  code: CODE,
  description: text(200),
  kind: FeeKindSchema,
  amountMinor: PositiveMinorUnitsSchema,
  /** The tax code the price is taxed under, or none. */
  taxCodeId: UUID.optional(),
  /** The intake (cohort) the price is for, or none. */
  intakeId: UUID.optional(),
});

/** One installment of a new plan: days after issue, or a fixed date. */
export const InstallmentInputSchema = z
  .strictObject({
    dueOffsetDays: z.int().min(0).max(730).optional(),
    dueOn: z.iso.date().optional(),
    shareBp: z.int().min(1).max(10_000),
  })
  .refine((line) => (line.dueOffsetDays === undefined) !== (line.dueOn === undefined), {
    message: 'give dueOffsetDays or dueOn',
  });

/** One installment plan of a new version; its shares add up to 10,000. */
export const InstallmentPlanInputSchema = z.strictObject({
  code: CODE,
  name: text(200),
  installments: z.array(InstallmentInputSchema).min(1).max(24),
});

/** Body of POST .../fee-schedules/{scheduleId}/versions: a whole draft at once. */
export const CreateFeeVersionRequestSchema = z.strictObject({
  effectiveFrom: z.iso.date(),
  currency: CurrencyCodeSchema,
  items: z.array(FeeItemInputSchema).min(1).max(50),
  installmentPlans: z.array(InstallmentPlanInputSchema).max(10).default([]),
});

/** Body of POST .../fee-schedule-versions/{versionId}/reject. */
export const RejectRequestSchema = z.strictObject({ reasonCode: RejectReasonSchema });

/** A fee item. */
export const FeeItemSchema = z.strictObject({
  id: UUID,
  code: z.string(),
  description: z.string(),
  kind: FeeKindSchema,
  amountMinor: MinorUnitsSchema,
  taxCodeId: UUID.nullable(),
  intakeId: UUID.nullable(),
});

/** An installment plan. */
export const InstallmentPlanSchema = z.strictObject({
  id: UUID,
  code: z.string(),
  name: z.string(),
  installments: z.array(
    z.strictObject({
      lineNo: z.int(),
      dueOffsetDays: z.int().nullable(),
      dueOn: z.iso.date().nullable(),
      shareBp: z.int(),
    }),
  ),
});

/** A fee schedule version with its items and plans. */
export const FeeScheduleVersionSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  feeScheduleId: UUID,
  versionNo: z.int(),
  effectiveFrom: z.iso.date(),
  currency: CurrencyCodeSchema,
  status: z.enum(['draft', 'submitted', 'approved', 'rejected']),
  createdBy: UUID,
  submittedBy: UUID.nullable(),
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  decisionReasonCode: z.string().nullable(),
  items: z.array(FeeItemSchema),
  installmentPlans: z.array(InstallmentPlanSchema),
});

// ---------------------------------------------------------------------------
// Student awards
// ---------------------------------------------------------------------------

/** Body of POST .../student-awards: a fixed amount or a percentage. */
export const RequestStudentAwardRequestSchema = z
  .strictObject({
    studentPersonId: UUID,
    /** The owner of the fee version (HQ or the franchise, DM-2). */
    feeTenantId: UUID,
    feeScheduleVersionId: UUID,
    kind: z.enum(['scholarship', 'waiver', 'discount']),
    appliesToKind: z.enum(['tuition', 'application', 'service', 'per_student']).default('tuition'),
    amountMinor: PositiveMinorUnitsSchema.optional(),
    percentBp: z.int().min(1).max(10_000).optional(),
    reasonCode: AwardReasonSchema,
  })
  .refine((award) => (award.amountMinor === undefined) !== (award.percentBp === undefined), {
    message: 'give amountMinor or percentBp',
  });

/** A student award. */
export const StudentAwardSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  studentPersonId: UUID,
  feeTenantId: UUID,
  feeScheduleVersionId: UUID,
  kind: z.enum(['scholarship', 'waiver', 'discount']),
  appliesToKind: z.string(),
  amountMinor: MinorUnitsSchema.nullable(),
  currency: CurrencyCodeSchema.nullable(),
  percentBp: z.int().nullable(),
  reasonCode: z.string(),
  status: z.enum(['requested', 'approved', 'rejected']),
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  decisionReasonCode: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

/** Body of POST .../invoices: a draft priced from an approved fee version. */
export const DraftInvoiceRequestSchema = z
  .strictObject({
    /** The student billed, or for a deposit invoice the applicant. */
    studentPersonId: UUID,
    /**
     * A deposit invoice (Milestone 2 task 5): the pending deposit condition
     * of the applicant's accepted offer. HQ book only, one line: the
     * intake's deposit item.
     */
    depositConditionId: UUID.optional(),
    feeTenantId: UUID,
    feeScheduleVersionId: UUID,
    /** A plan of the same version, or a due date. */
    installmentPlanId: UUID.optional(),
    dueOn: z.iso.date().optional(),
    lines: z
      .array(
        z.strictObject({
          feeItemId: UUID,
          quantity: z.int().min(1).max(1000).default(1),
          /** An approved award of this student on this version and fee kind. */
          studentAwardId: UUID.optional(),
        }),
      )
      .min(1)
      .max(100),
    /** The bill-to details as they must appear on the issued invoice (stored encrypted). */
    billTo: z.strictObject({
      legalName: text(200),
      address: text(500).optional(),
      taxId: text(64).optional(),
    }),
  })
  .refine((draft) => (draft.installmentPlanId === undefined) !== (draft.dueOn === undefined), {
    message: 'give installmentPlanId or dueOn',
  });

/** Body of POST .../invoices/{invoiceId}/issue and .../credit-notes/{id}/approve. */
export const IssueRequestSchema = z.strictObject({
  /** The document date in the book's time zone: the server's date, give or take a day. */
  issuedOn: z.iso.date(),
});

/** One invoice line: the price snapshot of a fee item, less an award. */
export const InvoiceLineSchema = z.strictObject({
  lineNo: z.int(),
  feeItemId: UUID,
  feeKind: FeeKindSchema,
  description: z.string(),
  quantity: z.int(),
  unitAmountMinor: MinorUnitsSchema,
  discountMinor: MinorUnitsSchema,
  studentAwardId: UUID.nullable(),
  amountMinor: MinorUnitsSchema,
  taxCodeId: UUID.nullable(),
  /**
   * The tuition intake copied from the fee item when the line was written
   * (Milestone 2 task 8); null for fees of no cohort and for lines written
   * before the copy, whose intake the fee item still holds.
   */
  intakeId: UUID.nullable(),
  taxes: z.array(
    z.strictObject({
      taxRateVersionId: UUID,
      rateBp: z.int(),
      baseMinor: MinorUnitsSchema,
      taxMinor: MinorUnitsSchema,
    }),
  ),
});

/** An invoice; the total is derived from its lines and taxes (no stored total). */
export const InvoiceSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  invoiceNumber: z.string().nullable(),
  status: z.enum(['draft', 'issued', 'cancelled']),
  studentPersonId: UUID,
  /** Set on a deposit invoice: the offer condition it pays (Milestone 2 task 5). */
  depositConditionId: UUID.nullable(),
  feeTenantId: UUID,
  feeScheduleVersionId: UUID,
  currency: CurrencyCodeSchema,
  installmentPlanId: UUID.nullable(),
  dueOn: z.iso.date().nullable(),
  issuedOn: z.iso.date().nullable(),
  issuedAt: z.iso.datetime().nullable(),
  taxRounding: z
    .strictObject({ scope: z.enum(['line', 'invoice']), mode: z.enum(['half_up', 'half_even']) })
    .nullable(),
  journalEntryId: UUID.nullable(),
  /**
   * The student's program enrollment of the invoice's program, recorded at
   * issue (Milestone 2 task 7); null for a draft, a fee without a program,
   * or a student with no enrollment of it.
   */
  programEnrollmentId: UUID.nullable(),
  /**
   * The award text recorded at issue, word for word from the program
   * authorization (HEF-03; owner decision 2026-12-21). Checkout must confirm
   * this `disclosureId`.
   */
  award: z
    .strictObject({
      disclosureId: UUID,
      awardingBody: z.string(),
      recognitionNotes: z.string(),
    })
    .nullable(),
  lines: z.array(InvoiceLineSchema),
  installments: z.array(
    z.strictObject({
      installmentNo: z.int(),
      dueOn: z.iso.date(),
      amountMinor: MinorUnitsSchema,
    }),
  ),
  subtotalMinor: MinorUnitsSchema,
  taxMinor: MinorUnitsSchema,
  totalMinor: MinorUnitsSchema,
  /** Net plus tax credited by issued credit notes. */
  creditedMinor: MinorUnitsSchema,
  createdAt: z.iso.datetime(),
});

/** An invoice in a list (no lines). */
export const InvoiceSummarySchema = InvoiceSchema.omit({ lines: true, installments: true });

/** Query of GET .../invoices. */
export const ListInvoicesQuerySchema = PageQuerySchema.extend({
  studentPersonId: UUID.optional(),
  status: z.enum(['draft', 'issued', 'cancelled']).optional(),
});
/** A page of invoices. */
export const InvoicePageSchema = pageSchema(InvoiceSummarySchema);

// ---------------------------------------------------------------------------
// Credit notes
// ---------------------------------------------------------------------------

/** Body of POST .../invoices/{invoiceId}/credit-notes. */
export const RequestCreditNoteRequestSchema = z.strictObject({
  reasonCode: CreditReasonSchema,
  lines: z
    .array(
      z.strictObject({
        invoiceLineNo: z.int().min(1).max(100),
        /** The net amount credited on that line (its tax follows). */
        amountMinor: PositiveMinorUnitsSchema,
      }),
    )
    .min(1)
    .max(100),
});

/** A credit note. */
export const CreditNoteSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  invoiceId: UUID,
  creditNoteNumber: z.string().nullable(),
  reasonCode: z.string(),
  status: z.enum(['requested', 'issued', 'rejected']),
  currency: CurrencyCodeSchema,
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
  issuedOn: z.iso.date().nullable(),
  journalEntryId: UUID.nullable(),
  lines: z.array(
    z.strictObject({
      lineNo: z.int(),
      invoiceLineNo: z.int(),
      amountMinor: MinorUnitsSchema,
      taxMinor: MinorUnitsSchema,
    }),
  ),
  totalMinor: MinorUnitsSchema,
  /**
   * The facts a withdrawal's unpaid-rest note was computed from, for its
   * approver (Milestone 2 task 6 follow-up); null on every other note.
   */
  withdrawal: z
    .strictObject({
      withdrawnOn: z.iso.date(),
      termStartsOn: z.iso.date(),
      termEndsOn: z.iso.date(),
      entitlementMinor: MinorUnitsSchema,
    })
    .nullable(),
});

/** Path of the routes of a book. */
export type BillingTenantParams = z.infer<typeof BillingTenantParamsSchema>;
/** Body of POST .../fee-schedules. */
export type CreateFeeScheduleRequest = z.infer<typeof CreateFeeScheduleRequestSchema>;
/** A fee schedule. */
export type FeeSchedule = z.infer<typeof FeeScheduleSchema>;
/** A page of fee schedules. */
export type FeeSchedulePage = z.infer<typeof FeeSchedulePageSchema>;
/** Query of GET .../fee-schedules. */
export type ListFeeSchedulesQuery = z.infer<typeof ListFeeSchedulesQuerySchema>;
/** Body of POST .../versions. */
export type CreateFeeVersionRequest = z.infer<typeof CreateFeeVersionRequestSchema>;
/** A fee schedule version. */
export type FeeScheduleVersion = z.infer<typeof FeeScheduleVersionSchema>;
/** Body of a reject route. */
export type RejectRequest = z.infer<typeof RejectRequestSchema>;
/** Body of POST .../student-awards. */
export type RequestStudentAwardRequest = z.infer<typeof RequestStudentAwardRequestSchema>;
/** A student award. */
export type StudentAward = z.infer<typeof StudentAwardSchema>;
/** Body of POST .../invoices. */
export type DraftInvoiceRequest = z.infer<typeof DraftInvoiceRequestSchema>;
/** Body of an issue route. */
export type IssueRequest = z.infer<typeof IssueRequestSchema>;
/** An invoice. */
export type Invoice = z.infer<typeof InvoiceSchema>;
/** An invoice in a list. */
export type InvoiceSummary = z.infer<typeof InvoiceSummarySchema>;
/** A page of invoices. */
export type InvoicePage = z.infer<typeof InvoicePageSchema>;
/** Query of GET .../invoices. */
export type ListInvoicesQuery = z.infer<typeof ListInvoicesQuerySchema>;
/** Body of POST .../credit-notes. */
export type RequestCreditNoteRequest = z.infer<typeof RequestCreditNoteRequestSchema>;
/** A credit note. */
export type CreditNote = z.infer<typeof CreditNoteSchema>;
