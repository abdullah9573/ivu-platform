import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Applications and their documents (Milestone 1 task 24; SRS CMS-ADM-02,
// OPS-02, REG-01, REG-02; data model 2.6; milestone Decisions 17, 50, 51;
// decision log 2026-12-23).
//
// The applicant, signed in through the applicant client, works only on
// their own applications under `/v1/me/applications` (anyone else's answers
// 404, and an application number alone reads nothing):
//
// - POST   /v1/me/applications                 start a draft from a published
//   catalog entry: `{ catalogEntryId }`. The server takes the intake, the
//   program and, at submission, the handling franchise from the entry, never
//   from the body, and runs the enrollment gate (no override).
// - GET    /v1/me/applications                 the applicant's applications.
// - GET    /v1/me/applications/{id}            one application.
// - PATCH  /v1/me/applications/{id}            save the draft answers (`rowVersion`
//   for conflicts, 409 on an older one). The draft lives only on the server.
// - GET    /v1/me/applications/{id}/privacy-notice  the notice to read.
// - POST   /v1/me/applications/{id}/privacy-notice  record that the applicant
//   read that notice version (application processing is a contract, not a
//   consent purpose, so this is the notice version on the application, not a
//   consent event).
// - POST   /v1/me/applications/{id}/documents   attach one of the applicant's
//   uploads (`POST /v1/me/files`, purpose `admissions.evidence`, or
//   `admissions.identity_document` for kind `id` only).
// - DELETE /v1/me/applications/{id}/documents/{documentId}
// - POST   /v1/me/applications/{id}/submit     422 `admissions.application_incomplete`
//   with `errors` naming each missing field (CMS-ADM-02); 422
//   `admissions.applicant_under_18` (pilot minimum age, owner decision
//   2026-12-19); 409 for a closed intake or market.
// - POST   /v1/me/applications/{id}/withdraw
//
// Staff of the handling tenant (`admissions.application.review`) read
// submitted applications under `/v1/tenants/{tenantId}/applications`; HQ
// (`admissions.lead_dispute.decide`) moves one to another handling tenant
// with `POST /v1/applications/{id}/reassign`, recorded in its timeline.
//
// Request schemas are strict: the person, tenants, statuses, numbers and
// times come from the server (threat model API-1, API-4).

const UUID = z.uuid();

/** Text a person types: no control characters. */
function plainText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u);
}

/** A civil date `YYYY-MM-DD` that exists in the calendar. */
const CivilDate = z.iso.date();

/** Where an application stands (data model 2.6). `declined` is final (Decisions 50). */
export const ApplicationStatusSchema = z.enum([
  'draft',
  'submitted',
  'under_review',
  'waitlisted',
  'offer_made',
  'accepted',
  'declined',
  'rejected',
  'withdrawn',
]);

/** What a document is. `id` is an identity document, uploaded only under its sensitive purpose. */
export const AdmissionsDocumentKindSchema = z.enum(['transcript', 'id', 'english_test', 'other']);

/**
 * The accessible alternative to uploading (CMS-ADM-02; task 26): an
 * admissions officer checks the documents by video call or by post.
 */
export const AlternativeVerificationSchema = z.enum(['video_call', 'post']);

/**
 * The draft answers. Every field may be missing while it is a draft; the
 * submission names the missing ones. Stored encrypted under the person's
 * own key (D14).
 */
export const FormAnswersSchema = z.strictObject({
  /** ISO 3166-1 alpha-2 code of the country the applicant lives in. */
  countryOfResidence: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable()
    .default(null),
  /** `YYYY-MM-DD`. Applicants under 18 are refused at submission (pilot rule). */
  birthDate: CivilDate.nullable().default(null),
  highestQualification: plainText(200).nullable().default(null),
  alternativeVerification: AlternativeVerificationSchema.nullable().default(null),
});

/** Body of POST /v1/me/applications. */
export const CreateApplicationRequestSchema = z.strictObject({
  catalogEntryId: UUID,
});

/** Body of PATCH /v1/me/applications/{applicationId}: the whole answer set replaces the old one. */
export const SaveApplicationDraftRequestSchema = z.strictObject({
  formAnswers: FormAnswersSchema,
  rowVersion: z.int().min(1),
});

/** Body of POST /v1/me/applications/{applicationId}/privacy-notice. */
export const AcceptPrivacyNoticeRequestSchema = z.strictObject({
  noticeVersionId: UUID,
  rowVersion: z.int().min(1),
});

/** Body of POST /v1/me/applications/{applicationId}/documents. */
export const AttachAdmissionsDocumentRequestSchema = z.strictObject({
  kind: AdmissionsDocumentKindSchema,
  /** One of the caller's own uploads (POST /v1/me/files). */
  fileId: UUID,
});

/** Path of one application. */
export const ApplicationParamsSchema = z.strictObject({ applicationId: UUID });

/** Path of one attached document. */
export const ApplicationDocumentPathSchema = z.strictObject({
  applicationId: UUID,
  documentId: UUID,
});

/** Path of one application of a tenant. */
export const TenantApplicationParamsSchema = z.strictObject({
  tenantId: UUID,
  applicationId: UUID,
});

/** Path of a tenant's applications. */
export const ApplicationTenantParamsSchema = z.strictObject({ tenantId: UUID });

/** Query of the application lists: keyset pages, newest first, optionally one status. */
export const ListApplicationsQuerySchema = PageQuerySchema.extend({
  status: ApplicationStatusSchema.optional(),
});

/** Why HQ moves an application to another handling tenant (a code, never free text). */
export const ApplicationReassignReasonSchema = z.enum([
  'capacity',
  'territory',
  'dispute',
  'franchise_closed',
  'error',
  'other',
]);

/** Body of POST /v1/applications/{applicationId}/reassign. */
export const ReassignApplicationRequestSchema = z.strictObject({
  toTenantId: UUID,
  reasonCode: ApplicationReassignReasonSchema,
});

/** A file's check state, as the files module reports it (task 6). */
export const AdmissionsDocumentFileStatusSchema = z.enum([
  'awaiting_upload',
  'uploaded',
  'available',
  'rejected',
  'unknown',
]);

/** One attached document: no bytes, key, bucket or file name. */
export const AdmissionsDocumentSchema = z.strictObject({
  id: UUID,
  kind: AdmissionsDocumentKindSchema,
  fileId: UUID,
  /** Only `available` files (malware scan clean) count at submission. */
  fileStatus: AdmissionsDocumentFileStatusSchema,
  attachedAt: z.iso.datetime(),
});

/** One step of the application's timeline. */
export const ApplicationEventSchema = z.strictObject({
  /** `status`: the status changed; `reassigned`: HQ moved it to another handling tenant. */
  kind: z.enum(['status', 'reassigned']),
  status: ApplicationStatusSchema,
  at: z.iso.datetime(),
});

/** Commands the server lets the applicant run now. Screens never decide. */
export const ApplicationActionSchema = z.enum([
  'edit',
  'accept_privacy_notice',
  'submit',
  'withdraw',
]);

/** One of the signed-in applicant's applications. */
export const ApplicationSchema = z.strictObject({
  id: UUID,
  /** Made by the server at submission; null while a draft. */
  applicationNumber: z.string().nullable(),
  catalogEntryId: UUID,
  intakeId: UUID,
  programVersionId: UUID,
  status: ApplicationStatusSchema,
  /** Null when the answers can no longer be read (the person's key was erased). */
  formAnswers: FormAnswersSchema.nullable(),
  /** The privacy notice version the applicant read, and when. */
  privacyNoticeVersionId: UUID.nullable(),
  privacyNoticeAcceptedAt: z.iso.datetime().nullable(),
  documents: z.array(AdmissionsDocumentSchema),
  history: z.array(ApplicationEventSchema),
  allowedActions: z.array(ApplicationActionSchema),
  /** Optimistic concurrency: a save with an older value answers 409. */
  rowVersion: z.int().min(1),
  submittedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** One row of the applicant's list. */
export const ApplicationSummarySchema = z.strictObject({
  id: UUID,
  applicationNumber: z.string().nullable(),
  catalogEntryId: UUID,
  intakeId: UUID,
  programVersionId: UUID,
  status: ApplicationStatusSchema,
  submittedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
});

/** A page of the applicant's applications. */
export const ApplicationPageSchema = pageSchema(ApplicationSummarySchema);

/** The privacy notice an application asks the applicant to read. */
export const ApplicationPrivacyNoticeSchema = z.strictObject({
  noticeVersionId: UUID,
  title: z.string().max(200),
  versionNo: z.int().min(1),
  locale: z.string().max(35),
  effectiveFrom: CivilDate,
  /** The notice document (core.files, served by the privacy notice routes later). */
  fileId: UUID.nullable(),
});

/** A submitted application as staff of the handling tenant (or HQ) read it. */
export const StaffApplicationSchema = z.strictObject({
  id: UUID,
  applicationNumber: z.string(),
  personId: UUID,
  catalogEntryId: UUID,
  intakeId: UUID,
  programVersionId: UUID,
  handlingTenantId: UUID,
  /** The lead this application converted, in the handling tenant at submission. */
  leadId: UUID.nullable(),
  status: ApplicationStatusSchema,
  formAnswers: FormAnswersSchema.nullable(),
  privacyNoticeVersionId: UUID.nullable(),
  documents: z.array(AdmissionsDocumentSchema),
  history: z.array(ApplicationEventSchema),
  submittedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** One row of a tenant's application list. */
export const StaffApplicationSummarySchema = z.strictObject({
  id: UUID,
  applicationNumber: z.string(),
  personId: UUID,
  intakeId: UUID,
  programVersionId: UUID,
  handlingTenantId: UUID,
  status: ApplicationStatusSchema,
  submittedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** A page of a tenant's applications. */
export const StaffApplicationPageSchema = pageSchema(StaffApplicationSummarySchema);

/** An application status. */
export type ApplicationStatus = z.infer<typeof ApplicationStatusSchema>;
/** A document kind. */
export type AdmissionsDocumentKind = z.infer<typeof AdmissionsDocumentKindSchema>;
/** The draft answers. */
export type FormAnswers = z.infer<typeof FormAnswersSchema>;
/** Body of POST /v1/me/applications. */
export type CreateApplicationRequest = z.infer<typeof CreateApplicationRequestSchema>;
/** Body of the draft save. */
export type SaveApplicationDraftRequest = z.infer<typeof SaveApplicationDraftRequestSchema>;
/** Body of the privacy-notice step. */
export type AcceptPrivacyNoticeRequest = z.infer<typeof AcceptPrivacyNoticeRequestSchema>;
/** Body of a document attachment. */
export type AttachAdmissionsDocumentRequest = z.infer<typeof AttachAdmissionsDocumentRequestSchema>;
/** Query of the application lists. */
export type ListApplicationsQuery = z.infer<typeof ListApplicationsQuerySchema>;
/** Body of an HQ reassignment. */
export type ReassignApplicationRequest = z.infer<typeof ReassignApplicationRequestSchema>;
/** An attached document. */
export type AdmissionsDocument = z.infer<typeof AdmissionsDocumentSchema>;
/** One timeline step. */
export type ApplicationEvent = z.infer<typeof ApplicationEventSchema>;
/** An applicant command. */
export type ApplicationAction = z.infer<typeof ApplicationActionSchema>;
/** The applicant's application. */
export type Application = z.infer<typeof ApplicationSchema>;
/** One row of the applicant's list. */
export type ApplicationSummary = z.infer<typeof ApplicationSummarySchema>;
/** A page of the applicant's list. */
export type ApplicationPage = z.infer<typeof ApplicationPageSchema>;
/** The privacy notice of an application. */
export type ApplicationPrivacyNotice = z.infer<typeof ApplicationPrivacyNoticeSchema>;
/** The staff view of an application. */
export type StaffApplication = z.infer<typeof StaffApplicationSchema>;
/** One row of a tenant's list. */
export type StaffApplicationSummary = z.infer<typeof StaffApplicationSummarySchema>;
/** A page of a tenant's list. */
export type StaffApplicationPage = z.infer<typeof StaffApplicationPageSchema>;
