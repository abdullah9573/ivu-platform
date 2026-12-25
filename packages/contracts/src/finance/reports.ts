import * as z from 'zod';

// Pilot financial reports with export controls (Milestone 1 task 66;
// CMS-FIN-06, TEN-05; codes of task 65). Read-only reports of one book for
// one period, computed from the ledger (and, for ageing and collections,
// the invoices and allocations behind it): every amount is a non-negative
// number of minor units as a string of digits, with its side and currency
// in their own columns, never a JavaScript number. The rows hold IDs, codes
// and amounts only, never a name or the bill-to details.
//
// An export goes through core.data_exports (task 57): the HQ finance
// officer requests it, a second person approves it at /v1/data-exports,
// the requester packages it as formula-safe CSV and downloads it with a
// five-minute, single-use link; every download is audited.

const UUID = z.uuid();
/** A civil date, `YYYY-MM-DD`. */
const DateSchema = z.iso.date();

/** The pilot reports (CMS-FIN-06). */
export const FinanceReportCodeSchema = z.enum([
  'trial_balance',
  'receivables_ageing',
  'invoices_collected',
  'refunds',
  'deferred_revenue',
  'unmatched_reconciliation',
]);

/** Path of GET /v1/tenants/{tenantId}/finance-reports/{reportCode}. */
export const FinanceReportParamsSchema = z.strictObject({
  tenantId: UUID,
  reportCode: FinanceReportCodeSchema,
});

/**
 * Path of GET /v1/tenants/{tenantId}/finance-reports/{reportCode}/hq-book
 * (Milestone 2 task 8b): a franchise's view of the HQ book, limited to its
 * own linked students, for the two reports that read invoices.
 */
export const FranchiseHqViewParamsSchema = z.strictObject({
  tenantId: UUID,
  reportCode: z.enum(['receivables_ageing', 'invoices_collected']),
});

/** The period of a report: both days included, at most 366 days. */
export const FinanceReportQuerySchema = z
  .strictObject({ periodFrom: DateSchema, periodTo: DateSchema })
  .refine((query) => query.periodFrom <= query.periodTo, {
    message: 'periodFrom is on or before periodTo',
    path: ['periodTo'],
  });

/** One report: fixed columns per report, rows of strings (at most 10,000). */
export const FinanceReportSchema = z.strictObject({
  reportCode: FinanceReportCodeSchema,
  tenantId: UUID,
  periodFrom: DateSchema,
  periodTo: DateSchema,
  columns: z.array(z.string().max(64)).max(16),
  rows: z.array(z.array(z.string().max(160)).max(16)).max(10000),
});

/** Path of the book's report exports. */
export const ReportExportTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of the routes on one report export. */
export const ReportExportParamsSchema = z.strictObject({ tenantId: UUID, exportId: UUID });

/** Body of POST /v1/tenants/{tenantId}/finance-report-exports. */
export const RequestReportExportRequestSchema = z
  .strictObject({
    reportCode: FinanceReportCodeSchema,
    periodFrom: DateSchema,
    periodTo: DateSchema,
  })
  .refine((body) => body.periodFrom <= body.periodTo, {
    message: 'periodFrom is on or before periodTo',
    path: ['periodTo'],
  });

/** One report export. */
export const ReportExportSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  /** The core.data_exports request a second person approves at /v1/data-exports. */
  dataExportId: UUID,
  reportCode: FinanceReportCodeSchema,
  periodFrom: DateSchema,
  periodTo: DateSchema,
  rowCount: z.number().int().min(0).max(10000),
  subjectCount: z.number().int().min(0).max(10000),
  /**
   * `prepared` once the package is stored (not downloadable), `ready` once the
   * approved core export is released; then links may be made for 24 hours.
   */
  status: z.enum(['requested', 'prepared', 'ready']),
  requestedBy: UUID,
  releasedAt: z.iso.datetime().nullable(),
});

/** A download link: a portal-relative path with a one-time token, and when it ends. */
export const ReportExportLinkSchema = z.strictObject({
  url: z.string().max(512),
  expiresAt: z.iso.datetime(),
});

/** Query of GET .../finance-report-exports/{exportId}/file. */
export const ReportExportFileQuerySchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/** The downloaded package: formula-safe CSV text. */
export const ReportExportFileSchema = z.strictObject({
  fileName: z.string().max(128),
  contentType: z.literal('text/csv'),
  csv: z.string().max(5242880),
});

/** A pilot report code. */
export type FinanceReportCode = z.infer<typeof FinanceReportCodeSchema>;
/** Path of a report read. */
export type FinanceReportParams = z.infer<typeof FinanceReportParamsSchema>;
/** Query of a report read. */
export type FinanceReportQuery = z.infer<typeof FinanceReportQuerySchema>;
/** One report. */
export type FinanceReport = z.infer<typeof FinanceReportSchema>;
/** Path of the book's report exports. */
export type ReportExportTenantParams = z.infer<typeof ReportExportTenantParamsSchema>;
/** Path of one report export. */
export type ReportExportParams = z.infer<typeof ReportExportParamsSchema>;
/** Body of a report export request. */
export type RequestReportExportRequest = z.infer<typeof RequestReportExportRequestSchema>;
/** One report export. */
export type ReportExport = z.infer<typeof ReportExportSchema>;
/** A download link. */
export type ReportExportLink = z.infer<typeof ReportExportLinkSchema>;
/** Query of a download. */
export type ReportExportFileQuery = z.infer<typeof ReportExportFileQuerySchema>;
/** The downloaded package. */
export type ReportExportFile = z.infer<typeof ReportExportFileSchema>;
/** Path of a franchise's view of the HQ book. */
export type FranchiseHqViewParams = z.infer<typeof FranchiseHqViewParamsSchema>;
