import * as z from 'zod';
import { CurrencyCodeSchema, MinorUnitsSchema } from '../common/money.js';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Provider statement reconciliation (Milestone 1 task 32; CMS-FIN-03,
// FINF-04, FINF-05; database design D6 "Reconciliation"). An HQ finance
// officer uploads the provider's statement file through the files routes
// (purpose `finance.provider_statement`, scanned for malware) and imports
// it; a run matches its lines to payments exactly (provider reference,
// minor units, currency, payment date) and lists what does not match. A
// second person (the HQ finance approver, never the requester) posts the
// run: the provider fees and payouts go to the ledger and the provider
// clearing account must net to zero after a payout, or the run is flagged
// out of balance (the alert). Differences are settled only by adjustments
// (one person requests, a second approves; a wrong one is reversed, never
// edited); a second person closes the run once nothing is open.
//
// Money is minor units as a string of digits plus a currency code.

const UUID = z.uuid();
/** A civil date, `YYYY-MM-DD`. */
const DateSchema = z.iso.date();

/**
 * Body of POST /v1/tenants/{tenantId}/provider-statement-files: the exact
 * size and SHA-256 of a statement file to upload (purpose
 * `finance.provider_statement`, type `text/csv`, at most 1 MiB). The answer is
 * the files API's presigned POST; the file is checked (size, hash, malware,
 * plain text) before the import accepts it.
 */
export const StatementFileUploadRequestSchema = z.strictObject({
  sizeBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Path of one statement file upload. */
export const StatementFileParamsSchema = z.strictObject({ tenantId: UUID, fileId: UUID });

/** Path of the book's reconciliation routes. */
export const ReconciliationTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of the routes on one provider statement. */
export const ProviderStatementParamsSchema = z.strictObject({ tenantId: UUID, statementId: UUID });
/** Path of the routes on one reconciliation run. */
export const ReconciliationRunParamsSchema = z.strictObject({ tenantId: UUID, runId: UUID });
/** Path of the routes on one reconciliation adjustment. */
export const ReconciliationAdjustmentParamsSchema = z.strictObject({
  tenantId: UUID,
  adjustmentId: UUID,
});

/**
 * Body of POST /v1/tenants/{tenantId}/provider-statements: an available
 * (scanned, clean) upload of purpose `finance.provider_statement` and the
 * book's provider account it belongs to. The same file again answers 200
 * with the statement it already made: nothing new is imported.
 */
export const ImportStatementRequestSchema = z.strictObject({
  providerAccountId: UUID,
  fileId: UUID,
});

/** One imported provider statement. */
export const ProviderStatementSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  providerAccountId: UUID,
  statementRef: z.string().max(128),
  currency: CurrencyCodeSchema,
  periodStart: DateSchema,
  periodEnd: DateSchema,
  format: z.string().max(64),
  fileId: UUID,
  lineCount: z.number().int().min(0).max(5000),
  importedBy: UUID,
  importedAt: z.iso.datetime(),
  /** `voided` after an approved two-person void: its days, reference and file are free again. */
  status: z.enum(['active', 'voided']),
  /** The live (proposed, posted or closed) run of the statement, if any. */
  liveRunId: UUID.nullable(),
});

/** Path of the routes on one opening cutoff. */
export const ReconciliationOpeningParamsSchema = z.strictObject({
  tenantId: UUID,
  openingId: UUID,
});

/**
 * Body of POST .../provider-accounts/{providerAccountId}/reconciliation-openings:
 * the first day reconciliation covers. The account's first statement starts
 * on it; the first run lists every payment dated before it that no run
 * reconciled as an opening item, settled through the ledger like any other.
 * A second person approves it; it never changes after.
 */
export const RequestOpeningRequestSchema = z.strictObject({ cutoffDate: DateSchema });

/** Path of POST .../provider-accounts/{providerAccountId}/reconciliation-openings. */
export const ProviderAccountParamsSchema = z.strictObject({
  tenantId: UUID,
  providerAccountId: UUID,
});

/** An opening cutoff request. */
export const ReconciliationOpeningSchema = z.strictObject({
  id: UUID,
  providerAccountId: UUID,
  cutoffDate: DateSchema,
  status: z.enum(['requested', 'approved', 'rejected']),
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
});

/** Path of the routes on one statement void. */
export const StatementVoidParamsSchema = z.strictObject({ tenantId: UUID, voidId: UUID });

/**
 * Body of POST .../provider-statements/{statementId}/voids: why a wrong
 * statement that no run has posted should be voided. A second person (the
 * HQ finance approver, never the requester or the importer) decides.
 */
export const RequestStatementVoidRequestSchema = z.strictObject({
  reasonCode: z.enum(['wrong_period', 'wrong_file', 'wrong_account', 'duplicate', 'other']),
});

/** Body of POST .../statement-voids/{voidId}/decision. */
export const DecideStatementVoidRequestSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
});

/** A statement void request. */
export const StatementVoidSchema = z.strictObject({
  id: UUID,
  statementId: UUID,
  reasonCode: z.enum(['wrong_period', 'wrong_file', 'wrong_account', 'duplicate', 'other']),
  status: z.enum(['requested', 'approved', 'rejected']),
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
});

/** What kind of difference an item is. */
export const ReconciliationItemKindSchema = z.enum([
  'charge_not_found',
  'charge_mismatch',
  'charge_already_reconciled',
  'line_unsupported',
  'line_already_reconciled',
  'payment_not_on_statement',
  'payment_recorded_late',
  'opening_payment',
]);

/** One entry of the unmatched queue. */
export const ReconciliationItemSchema = z.strictObject({
  id: UUID,
  runId: UUID,
  kind: ReconciliationItemKindSchema,
  /** The statement line, when the item is a line. */
  lineNo: z.number().int().min(1).max(5000).nullable(),
  lineKind: z.enum(['charge', 'refund', 'fee', 'payout', 'dispute']).nullable(),
  providerRef: z.string().max(128).nullable(),
  /** The line's amount (positive), when the item is a line. */
  lineAmountMinor: MinorUnitsSchema.nullable(),
  bookedOn: DateSchema.nullable(),
  /** The payment the item names (a mismatch, or one the statement does not show). */
  paymentId: UUID.nullable(),
  /** What the difference does to provider clearing if the statement is right. */
  differenceMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
  /** `open` until an approved, unreversed adjustment settles it. */
  status: z.enum(['open', 'settled']),
});

/** Query of GET /v1/tenants/{tenantId}/reconciliation-items: the queue. */
export const ListReconciliationItemsQuerySchema = PageQuerySchema.extend({
  runId: UUID.optional(),
  status: z.enum(['open', 'settled']).default('open'),
});

/** One page of the unmatched queue. */
export const ReconciliationItemPageSchema = pageSchema(ReconciliationItemSchema);

/** Why an adjustment is made (a fixed code, never free text). */
export const AdjustmentReasonSchema = z.enum([
  'unrecorded_payment',
  'amount_difference',
  'date_difference',
  'missing_from_statement',
  'provider_refund',
  'provider_dispute',
  'provider_error',
  'duplicate_listing',
  'correction',
]);

/** A reconciliation adjustment. */
export const ReconciliationAdjustmentSchema = z.strictObject({
  id: UUID,
  runId: UUID,
  itemId: UUID.nullable(),
  /** The item's difference, which a settling adjustment must equal (null without an item). */
  itemDifferenceMinor: MinorUnitsSchema.nullable(),
  /** + Dr provider clearing / Cr suspense; - the other way; 0 settles without money. */
  amountMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
  reasonCode: AdjustmentReasonSchema,
  reversesAdjustmentId: UUID.nullable(),
  status: z.enum(['requested', 'approved', 'rejected']),
  requestedBy: UUID,
  decidedBy: UUID.nullable(),
  journalEntryId: UUID.nullable(),
});

/** One reconciliation run with its counts and the provider clearing balance. */
export const ReconciliationRunSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  statementId: UUID,
  providerAccountId: UUID,
  currency: CurrencyCodeSchema,
  status: z.enum(['proposed', 'superseded', 'posted', 'closed']),
  requestedBy: UUID,
  approvedBy: UUID.nullable(),
  closedBy: UUID.nullable(),
  lineCount: z.number().int().min(0),
  matchedCount: z.number().int().min(0),
  openItemCount: z.number().int().min(0),
  feeTotalMinor: MinorUnitsSchema,
  payoutTotalMinor: MinorUnitsSchema,
  /** Provider clearing through the statement's last day, now. */
  clearingBalanceMinor: MinorUnitsSchema,
  /** Set when posted: true when clearing did not net to zero after a payout (the alert). */
  outOfBalance: z.boolean().nullable(),
  /** The adjustments of the run, oldest first (at most 200). */
  adjustments: z.array(ReconciliationAdjustmentSchema).max(200),
});

/**
 * Body of POST .../reconciliation-runs/{runId}/adjustments: the item it
 * settles, with exactly the item's difference (or no item, for the run as a
 * whole, with any non-zero amount), the signed amount and a reason;
 * or the exact reversal of an approved adjustment (`reversesAdjustmentId`,
 * reason `correction`, the negated amount, the same item).
 */
export const RequestAdjustmentRequestSchema = z.strictObject({
  itemId: UUID.optional(),
  amountMinor: z.string().regex(/^(?:0|-?[1-9][0-9]{0,14})$/, 'minor units, as a string'),
  reasonCode: AdjustmentReasonSchema,
  reversesAdjustmentId: UUID.optional(),
});

/** Body of POST .../reconciliation-adjustments/{adjustmentId}/decision. */
export const DecideAdjustmentRequestSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
});

/** Body of a statement file upload. */
export type StatementFileUploadRequest = z.infer<typeof StatementFileUploadRequestSchema>;
/** Path of one statement file upload. */
export type StatementFileParams = z.infer<typeof StatementFileParamsSchema>;
/** Path of the book's reconciliation routes. */
export type ReconciliationTenantParams = z.infer<typeof ReconciliationTenantParamsSchema>;
/** Path of one statement. */
export type ProviderStatementParams = z.infer<typeof ProviderStatementParamsSchema>;
/** Path of one run. */
export type ReconciliationRunParams = z.infer<typeof ReconciliationRunParamsSchema>;
/** Path of one adjustment. */
export type ReconciliationAdjustmentParams = z.infer<typeof ReconciliationAdjustmentParamsSchema>;
/** Path of one opening cutoff. */
export type ReconciliationOpeningParams = z.infer<typeof ReconciliationOpeningParamsSchema>;
/** Body of an opening cutoff request. */
export type RequestOpeningRequest = z.infer<typeof RequestOpeningRequestSchema>;
/** Path of a provider account's routes. */
export type ProviderAccountParams = z.infer<typeof ProviderAccountParamsSchema>;
/** An opening cutoff request. */
export type ReconciliationOpening = z.infer<typeof ReconciliationOpeningSchema>;
/** Path of one statement void. */
export type StatementVoidParams = z.infer<typeof StatementVoidParamsSchema>;
/** Body of a statement void request. */
export type RequestStatementVoidRequest = z.infer<typeof RequestStatementVoidRequestSchema>;
/** Body of a statement void decision. */
export type DecideStatementVoidRequest = z.infer<typeof DecideStatementVoidRequestSchema>;
/** A statement void request. */
export type StatementVoid = z.infer<typeof StatementVoidSchema>;
/** Body of the statement import. */
export type ImportStatementRequest = z.infer<typeof ImportStatementRequestSchema>;
/** One imported provider statement. */
export type ProviderStatement = z.infer<typeof ProviderStatementSchema>;
/** What kind of difference an item is. */
export type ReconciliationItemKind = z.infer<typeof ReconciliationItemKindSchema>;
/** One entry of the unmatched queue. */
export type ReconciliationItem = z.infer<typeof ReconciliationItemSchema>;
/** Query of the queue. */
export type ListReconciliationItemsQuery = z.infer<typeof ListReconciliationItemsQuerySchema>;
/** One page of the queue. */
export type ReconciliationItemPage = z.infer<typeof ReconciliationItemPageSchema>;
/** Why an adjustment is made. */
export type AdjustmentReason = z.infer<typeof AdjustmentReasonSchema>;
/** A reconciliation adjustment. */
export type ReconciliationAdjustment = z.infer<typeof ReconciliationAdjustmentSchema>;
/** One reconciliation run. */
export type ReconciliationRun = z.infer<typeof ReconciliationRunSchema>;
/** Body of an adjustment request. */
export type RequestAdjustmentRequest = z.infer<typeof RequestAdjustmentRequestSchema>;
/** Body of an adjustment decision. */
export type DecideAdjustmentRequest = z.infer<typeof DecideAdjustmentRequestSchema>;
