import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Refunds with dual approval and the franchise refund rules (Milestone 1
// task 54; CMS-FIN-03, FINF-04, REG-06; milestone Decisions 36, 43, 45). A
// finance officer requests a refund of one succeeded payment; a second
// person (a finance approver of the book, never the requester or the
// payer) approves it after a fresh step-up, and the server sends it to the
// provider of the original payment, the only method a refund goes back to.
// The database refuses a refund above what the franchise's refund rules
// allow or above what is left of the payment's captured amount. HQ finance
// approvers propose a franchise's refund rules; a second one approves them.
//
// Money is minor units as a string of digits plus a currency code.

const UUID = z.uuid();
/** A civil date, `YYYY-MM-DD`. */
const DateSchema = z.iso.date();
/** A positive amount in minor units (at most 15 digits, as the ledger takes). */
const PositiveMinorSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,14}$/, 'positive minor units, as a string');

/** Why a refund is made (a fixed code, never free text). */
export const RefundReasonSchema = z.enum(['withdrawal', 'program_cancelled', 'franchise_closed']);

/** Path of the refund request route: the payment to refund in one book. */
export const PaymentRefundParamsSchema = z.strictObject({ tenantId: UUID, paymentId: UUID });
/** Path of the routes on one refund. */
export const RefundParamsSchema = z.strictObject({ tenantId: UUID, refundId: UUID });
/** Path of the book's refund list. */
export const RefundTenantParamsSchema = z.strictObject({ tenantId: UUID });

/**
 * Body of POST /v1/tenants/{tenantId}/payments/{paymentId}/refunds. A
 * withdrawal names the day the student withdrew (not in the future); the
 * term comes from the invoice's tuition intake on the server. A
 * cancellation of the program or the closure of the franchise refunds
 * everything paid, the application fee included (Decisions 36). The money
 * goes back to the payment's own method; no other destination exists.
 */
export const RequestRefundRequestSchema = z
  .strictObject({
    amountMinor: PositiveMinorSchema,
    reasonCode: RefundReasonSchema,
    withdrawnOn: DateSchema.optional(),
  })
  .refine((body) => (body.reasonCode === 'withdrawal') === (body.withdrawnOn !== undefined), {
    message: 'a withdrawal, and only a withdrawal, names its day',
    path: ['withdrawnOn'],
  });

/**
 * Body of POST /v1/tenants/{tenantId}/invoices/{invoiceId}/withdrawal-credit-note
 * (Milestone 2 task 6 follow-up): a withdrawal with nothing to refund names
 * the day the student withdrew (not in the future); the server reads the
 * term and computes the unpaid rest of the tuition they no longer owe.
 */
export const RequestWithdrawalCreditNoteRequestSchema = z.strictObject({
  withdrawnOn: DateSchema,
});

/** Body of POST .../refunds/{refundId}/decision. */
export const DecideRefundRequestSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
});

/** One refund. */
export const RefundSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  paymentId: UUID,
  invoiceId: UUID,
  amountMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
  reasonCode: RefundReasonSchema,
  withdrawnOn: DateSchema.nullable(),
  termStartsOn: DateSchema.nullable(),
  termEndsOn: DateSchema.nullable(),
  /** The approved rule version applied, or null for the pilot default (Decisions 36). */
  ruleVersionId: UUID.nullable(),
  /** What the rules entitle the student to on the invoice. */
  entitlementMinor: MinorUnitsSchema,
  /** What was still refundable on the invoice when it was requested. */
  allowanceMinor: MinorUnitsSchema,
  /**
   * `sent` while the provider has not finished it (ask again with
   * POST .../send); `succeeded` once posted to the ledger.
   */
  status: z.enum(['requested', 'approved', 'rejected', 'sent', 'succeeded', 'failed']),
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
  refundDate: DateSchema.nullable(),
  journalEntryId: UUID.nullable(),
  /** The credit note of a withdrawal's unpaid rest requested with it (Milestone 2 task 6). */
  creditNoteId: UUID.nullable(),
});

/** Query of GET /v1/tenants/{tenantId}/refunds. */
export const ListRefundsQuerySchema = PageQuerySchema.extend({
  status: z.enum(['requested', 'approved', 'rejected', 'sent', 'succeeded', 'failed']).optional(),
});

/** One page of a book's refunds, newest last (id order). */
export const RefundPageSchema = pageSchema(RefundSchema);

/** Path of a franchise's refund rules (the rules tenant: a franchise, or HQ). */
export const RefundRulesParamsSchema = z.strictObject({ rulesTenantId: UUID });
/** Path of the routes on one refund rule version. */
export const RefundRuleVersionParamsSchema = z.strictObject({ versionId: UUID });

/**
 * Body of POST /v1/refund-rules/{rulesTenantId}/versions: a new version of
 * a franchise's refund rules, for invoices issued from `effectiveFrom`
 * (tomorrow or later; never backdated). The application fee and other
 * non-tuition lines are refunded only on cancellation or closure, which
 * always refund in full (Decisions 36); these two numbers are what a
 * franchise's rules may set. A second HQ finance approver approves it.
 */
export const ProposeRefundRuleRequestSchema = z.strictObject({
  effectiveFrom: DateSchema,
  /** Share of the tuition refunded on a withdrawal before the term starts (10000 = all). */
  preTermRefundBp: z.number().int().min(0).max(10000),
  /** The pro-rata refund applies while elapsed days are at most this share of the term (2500 = 25%). */
  proRataUntilBp: z.number().int().min(0).max(10000),
});

/** Body of POST /v1/refund-rule-versions/{versionId}/decision. */
export const DecideRefundRuleRequestSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
});

/** One version of a franchise's refund rules. */
export const RefundRuleVersionSchema = z.strictObject({
  id: UUID,
  rulesTenantId: UUID,
  versionNo: z.number().int().min(1),
  effectiveFrom: DateSchema,
  preTermRefundBp: z.number().int().min(0).max(10000),
  proRataUntilBp: z.number().int().min(0).max(10000),
  status: z.enum(['proposed', 'approved', 'rejected']),
  proposedBy: UUID,
  decidedBy: UUID.nullable(),
});

/** Query of GET /v1/refund-rules/{rulesTenantId}/versions. */
export const ListRefundRulesQuerySchema = PageQuerySchema;

/** One page of a franchise's refund rule versions, in id order. */
export const RefundRuleVersionPageSchema = pageSchema(RefundRuleVersionSchema);

/** Why a refund is made. */
export type RefundReason = z.infer<typeof RefundReasonSchema>;
/** Path of the refund request route. */
export type PaymentRefundParams = z.infer<typeof PaymentRefundParamsSchema>;
/** Path of the routes on one refund. */
export type RefundParams = z.infer<typeof RefundParamsSchema>;
/** Path of the book's refund list. */
export type RefundTenantParams = z.infer<typeof RefundTenantParamsSchema>;
/** Body of a refund request. */
export type RequestRefundRequest = z.infer<typeof RequestRefundRequestSchema>;
/** Body of POST .../invoices/{invoiceId}/withdrawal-credit-note. */
export type RequestWithdrawalCreditNoteRequest = z.infer<
  typeof RequestWithdrawalCreditNoteRequestSchema
>;
/** Body of a refund decision. */
export type DecideRefundRequest = z.infer<typeof DecideRefundRequestSchema>;
/** One refund. */
export type Refund = z.infer<typeof RefundSchema>;
/** Query of the refund list. */
export type ListRefundsQuery = z.infer<typeof ListRefundsQuerySchema>;
/** One page of refunds. */
export type RefundPage = z.infer<typeof RefundPageSchema>;
/** Path of a franchise's refund rules. */
export type RefundRulesParams = z.infer<typeof RefundRulesParamsSchema>;
/** Path of one refund rule version. */
export type RefundRuleVersionParams = z.infer<typeof RefundRuleVersionParamsSchema>;
/** Body of a refund rule proposal. */
export type ProposeRefundRuleRequest = z.infer<typeof ProposeRefundRuleRequestSchema>;
/** Body of a refund rule decision. */
export type DecideRefundRuleRequest = z.infer<typeof DecideRefundRuleRequestSchema>;
/** One refund rule version. */
export type RefundRuleVersion = z.infer<typeof RefundRuleVersionSchema>;
/** Query of the refund rule list. */
export type ListRefundRulesQuery = z.infer<typeof ListRefundRulesQuerySchema>;
/** One page of refund rule versions. */
export type RefundRuleVersionPage = z.infer<typeof RefundRuleVersionPageSchema>;
