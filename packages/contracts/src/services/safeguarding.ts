import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The safeguarding report route (Milestone 1 task 45, go-live gate (b);
// SRS OPS-09 "High-risk safeguarding report reaches designated human
// officer", REG-04; database design D15; decision log 2026-12-24).
//
// A franchise staff member reports a concern on their own tenant; the server
// routes it at once to the designated HQ safeguarding officer, or to the
// named alternate when the report is about the officer. Every decision on a
// case is a human's. Who reported and what was reported are need-to-know:
//
// - POST /v1/tenants/{tenantId}/safeguarding-reports            report
//   (`safeguarding.report.create`; Idempotency-Key; at most 5 per person a day).
// - GET  /v1/tenants/{tenantId}/safeguarding-reports/{reportId} the
//   reporter's own report: its status only.
// - GET  /v1/safeguarding-cases                     the officer's own cases
//   (`safeguarding.case.handle`).
// - GET  /v1/safeguarding-cases/{caseId}            one assigned case with
//   its notes (every read audited).
// - POST /v1/safeguarding-cases/{caseId}/notes      an officer's note.
// - POST /v1/safeguarding-cases/{caseId}/closure    close with an outcome
//   (step-up).
// - GET  /v1/safeguarding-case-assignments          the lead's routing
//   queue: IDs, status and assignees, never content
//   (`safeguarding.case.assign`).
// - POST /v1/safeguarding-case-assignments/{caseId}/grants  reassign or add
//   an eligible officer, never oneself (step-up); any other assignee gets
//   one 422 `services.assignee_invalid`.
// - GET  /v1/safeguarding-case-assignments/{caseId}/eligible-officers  the
//   officers who may take the case.
// - GET  /v1/safeguarding-designations/current      the designated officer
//   and the named alternate.
// - POST /v1/safeguarding-designations              name them (step-up).

const UUID = z.uuid();

/**
 * Text a person types: 1 to 4000 characters, no control characters except
 * line breaks and tabs. Stored only as an envelope under the case key; never
 * sent to audit, outbox, logs or notifications.
 */
const CASE_TEXT = z
  .string()
  .min(1)
  .max(4000)
  .regex(/^(?:[^\p{Cc}]|[\n\r\t])+$/u);

/** The reporter's judgement of urgency; every report reaches the officer the same way. */
export const SafeguardingPrioritySchema = z.enum(['high', 'standard']);

/** Where a case stands. */
export const SafeguardingCaseStatusSchema = z.enum(['open', 'closed']);

/** The officer's outcome when closing a case (a human decision). */
export const SafeguardingOutcomeSchema = z.enum([
  'referred_to_authorities',
  'support_provided',
  'no_further_action',
  'not_substantiated',
]);

/** Path of the report routes on a tenant. */
export const SafeguardingTenantParamsSchema = z.strictObject({ tenantId: UUID });

/** Path of the reporter's own report. */
export const SafeguardingReportParamsSchema = z.strictObject({ tenantId: UUID, reportId: UUID });

/** Path of the routes on one case. */
export const SafeguardingCaseParamsSchema = z.strictObject({ caseId: UUID });

/** Body of POST /v1/tenants/{tenantId}/safeguarding-reports. */
export const CreateSafeguardingReportRequestSchema = z.strictObject({
  priority: SafeguardingPrioritySchema,
  /** What happened, in the reporter's words. */
  description: CASE_TEXT,
  /**
   * The person the concern is about, when the reporter can name one on the
   * platform (a member of staff, a student). The case never goes to them.
   */
  subjectPersonId: UUID.optional(),
});

/** What the reporter sees of their report: never the officer, outcome or content. */
export const SafeguardingReportReceiptSchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  priority: SafeguardingPrioritySchema,
  status: SafeguardingCaseStatusSchema,
  createdAt: z.iso.datetime(),
});

/** One case in the officer's queue: IDs and codes only. */
export const SafeguardingCaseSummarySchema = z.strictObject({
  id: UUID,
  /** The tenant where it was reported. */
  tenantId: UUID,
  priority: SafeguardingPrioritySchema,
  status: SafeguardingCaseStatusSchema,
  createdAt: z.iso.datetime(),
  rowVersion: z.int().min(1),
  /**
   * A high-priority report past its reporter's daily limit: accepted, but
   * only the reporter's first such case of the day alerted the officer.
   */
  overLimit: z.boolean(),
});

/** A page of the officer's cases. */
export const SafeguardingCasePageSchema = pageSchema(SafeguardingCaseSummarySchema);

/** One note of a case: the report itself, or an officer's note. */
export const SafeguardingCaseNoteSchema = z.strictObject({
  id: UUID,
  kind: z.enum(['report', 'note']),
  /** The officer who wrote a note; null for the report. */
  authorPersonId: UUID.nullable(),
  text: CASE_TEXT,
  createdAt: z.iso.datetime(),
});

/** One assigned case with its notes (GET /v1/safeguarding-cases/{caseId}). */
export const SafeguardingCaseDetailSchema = SafeguardingCaseSummarySchema.extend({
  outcome: SafeguardingOutcomeSchema.nullable(),
  closedAt: z.iso.datetime().nullable(),
  /** The person the report is about, if the reporter named one. */
  subjectPersonId: UUID.nullable(),
  /**
   * A person a high-priority report past the daily limit named but the
   * database could not relate to the tenant: kept for the officer, unverified
   * and not used for routing.
   */
  unverifiedSubjectPersonId: UUID.nullable(),
  /** Who reported: shown only to the assigned officer, never to the subject. */
  reporterPersonId: UUID,
  notes: z.array(SafeguardingCaseNoteSchema).min(1).max(1000),
});

/** Body of POST /v1/safeguarding-cases/{caseId}/notes. */
export const AddSafeguardingNoteRequestSchema = z.strictObject({ text: CASE_TEXT });

/** Answer of a new note: its id. */
export const SafeguardingNoteCreatedSchema = z.strictObject({ id: UUID, caseId: UUID });

/** Body of POST /v1/safeguarding-cases/{caseId}/closure. */
export const CloseSafeguardingCaseRequestSchema = z.strictObject({
  outcome: SafeguardingOutcomeSchema,
  rowVersion: z.int().min(1),
});

/** One case in the lead's routing queue: IDs, codes and current assignees, never content. */
export const SafeguardingAssignmentSummarySchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  priority: SafeguardingPrioritySchema,
  status: SafeguardingCaseStatusSchema,
  createdAt: z.iso.datetime(),
  /** The officers who currently have the case; empty when it waits for a lead. */
  assigneePersonIds: z.array(UUID).max(100),
});

/** A page of the lead's routing queue. */
export const SafeguardingAssignmentPageSchema = pageSchema(SafeguardingAssignmentSummarySchema);

/** Query of the two case lists (newest first, keyset pages). */
export const ListSafeguardingCasesQuerySchema = PageQuerySchema;

/**
 * The officers a lead may give a case to (GET .../{caseId}/eligible-officers):
 * conflicted people are left out without a reason.
 */
export const SafeguardingEligibleOfficersSchema = z.strictObject({
  caseId: UUID,
  personIds: z.array(UUID).max(100),
});

/** Body of POST /v1/safeguarding-case-assignments/{caseId}/grants. */
export const GrantSafeguardingCaseRequestSchema = z.strictObject({
  /** A current HQ safeguarding officer: never the lead, never the case's subject. */
  personId: UUID,
  /** `reassign` ends every other current grant; `add` keeps them. */
  mode: z.enum(['reassign', 'add']),
});

/** Answer of a grant: the new access grant's id. */
export const SafeguardingCaseGrantSchema = z.strictObject({
  id: UUID,
  caseId: UUID,
  personId: UUID,
});

/** The designated officer and the named alternate (Q-37). */
export const SafeguardingDesignationSchema = z.strictObject({
  id: UUID,
  officerPersonId: UUID,
  alternatePersonId: UUID,
  designatedBy: UUID,
  createdAt: z.iso.datetime(),
});

/** Answer of GET /v1/safeguarding-designations/current. */
export const CurrentSafeguardingDesignationSchema = z.strictObject({
  designation: SafeguardingDesignationSchema.nullable(),
});

/** Body of POST /v1/safeguarding-designations: two different officers. */
export const DesignateSafeguardingOfficersRequestSchema = z
  .strictObject({ officerPersonId: UUID, alternatePersonId: UUID })
  .refine((body) => body.officerPersonId !== body.alternatePersonId, {
    message: 'the officer and the alternate are two different people',
    path: ['alternatePersonId'],
  });

/** The reporter's judgement of urgency. */
export type SafeguardingPriority = z.infer<typeof SafeguardingPrioritySchema>;
/** Where a case stands. */
export type SafeguardingCaseStatus = z.infer<typeof SafeguardingCaseStatusSchema>;
/** The officer's outcome when closing a case. */
export type SafeguardingOutcome = z.infer<typeof SafeguardingOutcomeSchema>;
/** Body of a report. */
export type CreateSafeguardingReportRequest = z.infer<typeof CreateSafeguardingReportRequestSchema>;
/** What the reporter sees of their report. */
export type SafeguardingReportReceipt = z.infer<typeof SafeguardingReportReceiptSchema>;
/** One case in the officer's queue. */
export type SafeguardingCaseSummary = z.infer<typeof SafeguardingCaseSummarySchema>;
/** A page of the officer's cases. */
export type SafeguardingCasePage = z.infer<typeof SafeguardingCasePageSchema>;
/** One note of a case. */
export type SafeguardingCaseNote = z.infer<typeof SafeguardingCaseNoteSchema>;
/** One assigned case with its notes. */
export type SafeguardingCaseDetail = z.infer<typeof SafeguardingCaseDetailSchema>;
/** Body of a new note. */
export type AddSafeguardingNoteRequest = z.infer<typeof AddSafeguardingNoteRequestSchema>;
/** Answer of a new note. */
export type SafeguardingNoteCreated = z.infer<typeof SafeguardingNoteCreatedSchema>;
/** Body of a closure. */
export type CloseSafeguardingCaseRequest = z.infer<typeof CloseSafeguardingCaseRequestSchema>;
/** One case in the lead's routing queue. */
export type SafeguardingAssignmentSummary = z.infer<typeof SafeguardingAssignmentSummarySchema>;
/** A page of the lead's routing queue. */
export type SafeguardingAssignmentPage = z.infer<typeof SafeguardingAssignmentPageSchema>;
/** Query of the case lists. */
export type ListSafeguardingCasesQuery = z.infer<typeof ListSafeguardingCasesQuerySchema>;
/** The officers a lead may give a case to. */
export type SafeguardingEligibleOfficers = z.infer<typeof SafeguardingEligibleOfficersSchema>;
/** Body of a grant. */
export type GrantSafeguardingCaseRequest = z.infer<typeof GrantSafeguardingCaseRequestSchema>;
/** Answer of a grant. */
export type SafeguardingCaseGrant = z.infer<typeof SafeguardingCaseGrantSchema>;
/** The designated officer and the named alternate. */
export type SafeguardingDesignation = z.infer<typeof SafeguardingDesignationSchema>;
/** Answer of the current designation. */
export type CurrentSafeguardingDesignation = z.infer<typeof CurrentSafeguardingDesignationSchema>;
/** Body of a designation. */
export type DesignateSafeguardingOfficersRequest = z.infer<
  typeof DesignateSafeguardingOfficersRequestSchema
>;
