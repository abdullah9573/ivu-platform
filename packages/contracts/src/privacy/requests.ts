import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Data-subject requests, export packages and retention rules (Milestone 1
// task 46, go-live gate (c); SRS SEC-08, TEN-06; data model 2.3). HQ answers
// every request, so the routes carry no tenant: the server fixes HQ.
//
// The person's own routes (`privacy.self.request`, any signed-in person):
// - POST /v1/me/privacy-requests: ask for an access export, a correction or
//   an erasure of your own data (never for someone else);
// - GET /v1/me/privacy-requests and .../{requestId}: your requests;
// - POST .../{requestId}/export-link: a short-lived, single-use download
//   link for your own released export;
// - GET .../{requestId}/export?token=...: the export package (JSON), for the
//   account the link was made for only; each download is audited.
//
// The privacy officer's routes (`privacy.dsr.manage` on HQ; the export
// approval needs `core.data_export.approve`), under /v1/privacy-requests:
// the queue and detail, recording a request received another way (a second
// officer accepts it: `intake-approval`), identity verification, deadline
// extension, rejection, rectification done, export preparation and approval,
// erasure plan, approval (a second officer) and resume, and confirming a
// manual erasure step. Approver, preparer, requester and subject are
// always different people; the database refuses otherwise.
//
// Request schemas are strict: a field that would set an actor, a status or
// a tenant is refused with 400. Answers carry IDs and codes only; no names,
// no free text.

const UUID = z.uuid();
const CODE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** What a person asks for (data model 2.3; restrict, port and object come later). */
export const PrivacyRequestKindSchema = z.enum(['access', 'rectify', 'erase']);

/** Where a request stands. */
export const PrivacyRequestStatusSchema = z.enum([
  'received',
  'in_progress',
  'awaiting_approval',
  'approved',
  'completed',
  'rejected',
]);

/** The parts of a person's record a correction may be about (codes, never values). */
export const RectifyFieldSchema = z.enum([
  'given_name',
  'family_name',
  'preferred_name',
  'date_of_birth',
  'email',
  'phone',
  'address',
  'nationality',
  'other',
]);

/** How the request reached HQ. */
export const PrivacyRequestChannelSchema = z.enum([
  'self_service',
  'email',
  'post',
  'phone',
  'in_person',
]);

/** How the officer confirmed the person is who they say. */
export const IdentityVerificationMethodSchema = z.enum([
  'signed_in_account',
  'document_check',
  'video_call',
  'in_person',
]);

/** The result of a completed request. */
export const PrivacyRequestOutcomeSchema = z.enum([
  'exported',
  'rectified',
  'erased',
  'erased_with_exceptions',
]);

/** A step the caller may take next on a request (for the officer's screen). */
export const PrivacyRequestActionSchema = z.enum([
  'accept_intake',
  'verify_identity',
  'extend',
  'reject',
  'complete_rectification',
  'prepare_export',
  'approve_export',
  'plan_erasure',
  'approve_erasure',
  'resume_erasure',
  // An approved erasure a later person hold stopped (task 67c follow-ups).
  'close_held_erasure',
]);

const RectifyFieldsSchema = z
  .array(RectifyFieldSchema)
  .min(1)
  .max(9)
  .refine((fields) => new Set(fields).size === fields.length, 'fields repeat');

/** Body of POST /v1/me/privacy-requests: your own request. */
export const CreateSelfPrivacyRequestRequestSchema = z
  .strictObject({
    kind: PrivacyRequestKindSchema,
    /** Required for `rectify` only. */
    rectifyFields: RectifyFieldsSchema.optional(),
  })
  .refine((body) => (body.kind === 'rectify') === (body.rectifyFields !== undefined), {
    message: 'rectifyFields is given exactly for a rectify request',
    path: ['rectifyFields'],
  });

/** Body of POST /v1/privacy-requests: a request an officer received another way. */
export const CreatePrivacyRequestRequestSchema = z
  .strictObject({
    subjectPersonId: UUID,
    kind: PrivacyRequestKindSchema,
    rectifyFields: RectifyFieldsSchema.optional(),
    receivedVia: PrivacyRequestChannelSchema.exclude(['self_service']),
  })
  .refine((body) => (body.kind === 'rectify') === (body.rectifyFields !== undefined), {
    message: 'rectifyFields is given exactly for a rectify request',
    path: ['rectifyFields'],
  });

/** Body of POST /v1/privacy-requests/{requestId}/verify-identity. */
export const VerifyIdentityRequestSchema = z.strictObject({
  method: IdentityVerificationMethodSchema,
});

/** Body of POST /v1/privacy-requests/{requestId}/extend: once, at most three months in all. */
export const ExtendPrivacyRequestRequestSchema = z.strictObject({
  extensionDays: z.int().min(1).max(60),
  reasonCode: CODE,
});

/** Body of POST /v1/privacy-requests/{requestId}/reject. */
export const RejectPrivacyRequestRequestSchema = z.strictObject({
  /** The legal basis of the refusal, a code such as `identity_not_verified`. */
  refusalBasis: CODE,
});

/** Path of the routes on one request. */
export const PrivacyRequestParamsSchema = z.strictObject({ requestId: UUID });

/** A target of an erasure: a module or an outside system that holds the person's data. */
export const ErasureTargetSchema = z.enum([
  'core_identity',
  'key_store',
  'keycloak',
  'franchise_application',
  'files',
  'invitations',
  'finance',
  'audit',
  'academic_record',
]);

/** Path of POST /v1/privacy-requests/{requestId}/tasks/{target}/confirm. */
export const ErasureTaskParamsSchema = z.strictObject({
  requestId: UUID,
  target: ErasureTargetSchema,
});

/**
 * An invitation an erasure could not match safely by address (unverified,
 * or another person holds it too): recorded for the officer, IDs only.
 */
export const InvitationCandidateSchema = z.strictObject({
  tenantId: UUID,
  invitationId: UUID,
  status: z.enum(['open', 'scrubbed', 'not_subject']),
  resolvedBy: UUID.nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** Answer of GET /v1/privacy-requests/{requestId}/invitation-candidates. */
export const InvitationCandidateListSchema = z.strictObject({
  items: z.array(InvitationCandidateSchema),
});

/** Path of POST .../invitation-candidates/{tenantId}/{invitationId}/resolve. */
export const InvitationCandidateParamsSchema = z.strictObject({
  requestId: UUID,
  tenantId: UUID,
  invitationId: UUID,
});

/**
 * Body of the resolve route: `scrubbed` (it was the subject's: its hash is
 * replaced and a pending one revoked) or `not_subject` (left as it is).
 */
export const ResolveInvitationCandidateRequestSchema = z.strictObject({
  resolution: z.enum(['scrubbed', 'not_subject']),
});

/** Query of GET /v1/privacy-requests: the queue, oldest first. */
export const ListPrivacyRequestsQuerySchema = PageQuerySchema.extend({
  status: PrivacyRequestStatusSchema.optional(),
});

/** Query of GET /v1/me/privacy-requests. */
export const ListSelfPrivacyRequestsQuerySchema = PageQuerySchema;

/** One step of an erasure: done, pending, or kept under a lawful retention exception. */
export const ErasureTaskSchema = z.strictObject({
  target: ErasureTargetSchema,
  action: z.enum(['erase', 'shred', 'keep']),
  status: z.enum(['pending', 'done', 'kept']),
  /** A step a person does outside IVU's code and confirms. */
  manual: z.boolean(),
  /** The legal basis that keeps the data (for `keep`). */
  exemptionCode: CODE.nullable(),
  /** The retention rule that keeps it (for `keep`). */
  retentionRuleId: UUID.nullable(),
  completedBy: UUID.nullable(),
  completedAt: z.iso.datetime().nullable(),
});

/** What an export withheld: never a value or a name. */
export const ExportRedactionSchema = z.strictObject({
  category: CODE,
  field: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/),
  /** The legal exemption, such as `third_party_rights` or `safeguarding_reporter_protection`. */
  exemption: CODE,
  count: z.int().min(1),
});

/** How many items each section of an export holds. */
export const ExportSectionSummarySchema = z.strictObject({
  category: CODE,
  count: z.int().min(0),
});

/** The export package of a request, as the officer and the approver review it. */
export const PrivacyExportSummarySchema = z.strictObject({
  id: UUID,
  sizeBytes: z.int().min(1),
  sections: z.array(ExportSectionSummarySchema),
  redactions: z.array(ExportRedactionSchema),
  preparedBy: UUID,
  createdAt: z.iso.datetime(),
  releasedAt: z.iso.datetime().nullable(),
  purgedAt: z.iso.datetime().nullable(),
});

/** A request as privacy officers and export approvers see it. */
export const PrivacyRequestSchema = z.strictObject({
  id: UUID,
  subjectPersonId: UUID,
  requestedBy: UUID,
  kind: PrivacyRequestKindSchema,
  rectifyFields: z.array(RectifyFieldSchema).nullable(),
  receivedVia: PrivacyRequestChannelSchema,
  receivedAt: z.iso.datetime(),
  dueAt: z.iso.datetime(),
  extendedAt: z.iso.datetime().nullable(),
  extensionReasonCode: CODE.nullable(),
  intakeApprovedBy: UUID.nullable(),
  identityVerifiedAt: z.iso.datetime().nullable(),
  verifiedBy: UUID.nullable(),
  verificationMethod: IdentityVerificationMethodSchema.nullable(),
  status: PrivacyRequestStatusSchema,
  handledBy: UUID.nullable(),
  approvedBy: UUID.nullable(),
  approvedAt: z.iso.datetime().nullable(),
  outcome: PrivacyRequestOutcomeSchema.nullable(),
  refusalBasis: CODE.nullable(),
  completedAt: z.iso.datetime().nullable(),
  /** The erasure plan and its evidence (erase requests). */
  tasks: z.array(ErasureTaskSchema),
  /** The export package (access requests), or null before it is prepared. */
  export: PrivacyExportSummarySchema.nullable(),
  allowedActions: z.array(PrivacyRequestActionSchema),
  /**
   * What keeps an approved erasure from completing now (Milestone 1 task
   * 24): a legal hold of the subject, or a lead converted from the subject
   * whose key is still pending destruction (also while a legal hold of the
   * lead's franchise keeps it). Only on a single erase request
   * that is approved; the next resume completes it once the list is empty.
   */
  completionBlockers: z.array(z.enum(['legal_hold', 'lead_key_destruction_pending'])).optional(),
});

/** A page of the request queue. */
export const PrivacyRequestPageSchema = pageSchema(PrivacyRequestSchema);

/** A request as its subject sees it: no staff identifiers. */
export const SelfPrivacyRequestSchema = z.strictObject({
  id: UUID,
  kind: PrivacyRequestKindSchema,
  rectifyFields: z.array(RectifyFieldSchema).nullable(),
  receivedAt: z.iso.datetime(),
  dueAt: z.iso.datetime(),
  status: PrivacyRequestStatusSchema,
  outcome: PrivacyRequestOutcomeSchema.nullable(),
  refusalBasis: CODE.nullable(),
  completedAt: z.iso.datetime().nullable(),
  /** The export can be downloaded now (released, not yet removed). */
  exportAvailable: z.boolean(),
});

/** A page of the person's own requests. */
export const SelfPrivacyRequestPageSchema = pageSchema(SelfPrivacyRequestSchema);

/** The export link token: 32 random bytes, base64url. */
export const ExportLinkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Answer of POST /v1/me/privacy-requests/{requestId}/export-link. */
export const ExportLinkSchema = z.strictObject({
  /** The API path to GET while signed in as the same account; used once. */
  url: z
    .string()
    .regex(/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export\?token=[A-Za-z0-9_-]{43}$/),
  expiresAt: z.iso.datetime(),
});

/** Query of GET /v1/me/privacy-requests/{requestId}/export. */
export const ExportDownloadQuerySchema = z.strictObject({ token: ExportLinkTokenSchema });

/** A JSON value inside an export item. */
const ExportValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** The export package the subject downloads. */
export const PrivacyExportPackageSchema = z.strictObject({
  format: z.literal('ivu.privacy-export.v1'),
  generatedAt: z.iso.datetime(),
  subjectPersonId: UUID,
  sections: z.array(
    z.strictObject({
      category: CODE,
      items: z.array(z.record(z.string(), ExportValueSchema)),
    }),
  ),
  redactions: z.array(ExportRedactionSchema),
});

/** A retention rule (read-only; changed through reviewed reference data). */
export const RetentionRuleSchema = z.strictObject({
  id: UUID,
  dataCategory: CODE,
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable(),
  versionNo: z.int().min(1),
  legalBasis: CODE,
  /** Months kept after the trigger event; null: kept permanently. */
  keepForMonths: z.int().min(1).nullable(),
  triggerEvent: CODE,
  action: z.enum(['delete', 'anonymise', 'shred', 'archive', 'keep']),
  /** `pending` until legal confirms the period for the country. */
  legalReview: z.enum(['pending', 'confirmed']),
  validFrom: z.iso.date(),
  status: z.enum(['published', 'retired']),
});

/** Answer of GET /v1/retention-rules. */
export const RetentionRuleListSchema = z.strictObject({ items: z.array(RetentionRuleSchema) });

export type PrivacyRequestKind = z.infer<typeof PrivacyRequestKindSchema>;
export type PrivacyRequestStatus = z.infer<typeof PrivacyRequestStatusSchema>;
export type RectifyField = z.infer<typeof RectifyFieldSchema>;
export type PrivacyRequestChannel = z.infer<typeof PrivacyRequestChannelSchema>;
export type IdentityVerificationMethod = z.infer<typeof IdentityVerificationMethodSchema>;
export type PrivacyRequestOutcome = z.infer<typeof PrivacyRequestOutcomeSchema>;
export type PrivacyRequestAction = z.infer<typeof PrivacyRequestActionSchema>;
export type CreateSelfPrivacyRequestRequest = z.infer<typeof CreateSelfPrivacyRequestRequestSchema>;
export type CreatePrivacyRequestRequest = z.infer<typeof CreatePrivacyRequestRequestSchema>;
export type VerifyIdentityRequest = z.infer<typeof VerifyIdentityRequestSchema>;
export type ExtendPrivacyRequestRequest = z.infer<typeof ExtendPrivacyRequestRequestSchema>;
export type RejectPrivacyRequestRequest = z.infer<typeof RejectPrivacyRequestRequestSchema>;
export type ErasureTarget = z.infer<typeof ErasureTargetSchema>;
export type ErasureTask = z.infer<typeof ErasureTaskSchema>;
export type ExportRedaction = z.infer<typeof ExportRedactionSchema>;
export type ExportSectionSummary = z.infer<typeof ExportSectionSummarySchema>;
export type PrivacyExportSummary = z.infer<typeof PrivacyExportSummarySchema>;
export type PrivacyRequest = z.infer<typeof PrivacyRequestSchema>;
export type PrivacyRequestPage = z.infer<typeof PrivacyRequestPageSchema>;
export type SelfPrivacyRequest = z.infer<typeof SelfPrivacyRequestSchema>;
export type SelfPrivacyRequestPage = z.infer<typeof SelfPrivacyRequestPageSchema>;
export type ListPrivacyRequestsQuery = z.infer<typeof ListPrivacyRequestsQuerySchema>;
export type ExportLink = z.infer<typeof ExportLinkSchema>;
export type PrivacyExportPackage = z.infer<typeof PrivacyExportPackageSchema>;
export type RetentionRule = z.infer<typeof RetentionRuleSchema>;
export type InvitationCandidate = z.infer<typeof InvitationCandidateSchema>;
export type InvitationCandidateList = z.infer<typeof InvitationCandidateListSchema>;
export type ResolveInvitationCandidateRequest = z.infer<
  typeof ResolveInvitationCandidateRequestSchema
>;
export type RetentionRuleList = z.infer<typeof RetentionRuleListSchema>;
