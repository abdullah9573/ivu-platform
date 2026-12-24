import * as z from 'zod';

// Tenant offboarding of an exited franchise (Milestone 1 task 52, go-live
// gate (e); SRS TEN-09 "revoke identities, keys, integrations and domains;
// preserve authoritative student records and legally required audit
// evidence; securely delete eligible local copies; the termination
// checklist and deletion/retention evidence are independently reviewed").
// An HQ holder of `core.tenant.offboard` opens the checklist of an exited
// franchise (`/v1/tenants/{tenantId}/offboarding`) and works its steps;
// the franchise's own data may be exported through the task 57 export path
// (a second person approves at /v1/data-exports) to a recipient HQ
// verified; an independent reviewer (`core.offboarding.review`) closes the
// checklist. Request schemas are strict: actors, times and counts come
// from the server.

const UUID = z.uuid();
const INSTANT = z.iso.datetime({ offset: true });
const CODE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** A checklist step that records evidence. */
export const OffboardingStepSchema = z.enum([
  'identities',
  'domains',
  'integrations',
  'local_copies',
  'export',
]);

/** One evidence row: codes and counts only. */
export const OffboardingEvidenceSchema = z.strictObject({
  id: UUID,
  step: OffboardingStepSchema,
  /** What kind of record, such as `lead_personal_data`. */
  category: CODE,
  disposition: z.enum(['verified', 'revoked', 'disabled', 'deleted', 'retained', 'exported']),
  /** How many records; null when the category is kept as a whole. */
  itemCount: z.number().int().min(0).nullable(),
  /** Why a record is kept (a retention rule, a legal hold, the authoritative record). */
  basisCode: CODE.nullable(),
  recordedBy: UUID,
  recordedAt: INSTANT,
});

/** The termination checklist of an exited franchise with its evidence. */
export const OffboardingSchema = z.strictObject({
  tenantId: UUID,
  id: UUID,
  status: z.enum(['open', 'submitted', 'closed']),
  openedBy: UUID,
  openedAt: INSTANT,
  identitiesCheckedBy: UUID.nullable(),
  identitiesCheckedAt: INSTANT.nullable(),
  domainsRevokedBy: UUID.nullable(),
  domainsRevokedAt: INSTANT.nullable(),
  integrationsDisabledBy: UUID.nullable(),
  integrationsDisabledAt: INSTANT.nullable(),
  localCopiesDeletedBy: UUID.nullable(),
  localCopiesDeletedAt: INSTANT.nullable(),
  /** The offboarding export (core.data_exports), if one was requested. */
  exportId: UUID.nullable(),
  submittedBy: UUID.nullable(),
  submittedAt: INSTANT.nullable(),
  reviewedBy: UUID.nullable(),
  reviewedAt: INSTANT.nullable(),
  rowVersion: z.number().int().min(1),
  evidence: z.array(OffboardingEvidenceSchema).max(1000),
});

/** Path of the offboarding routes of one franchise. */
export const OffboardingParamsSchema = z.strictObject({ tenantId: UUID });

/** Body of the step routes: empty, the server decides everything. */
export const OffboardingStepRequestSchema = z.strictObject({});

/** Body of POST .../offboarding/export. */
export const RequestOffboardingExportRequestSchema = z
  .strictObject({
    /** Purpose-bound (TEN-05): a code, never free text. */
    purposeCode: CODE,
    /** The person HQ verified to receive it: a former member of the franchise. */
    recipientPersonId: UUID,
    /**
     * One row per record with the students' numbers (personal data); needs a
     * lawful basis. Without it the package holds counts per status only.
     */
    includePersonalData: z.boolean(),
    lawfulBasis: z.enum(['data_processing_agreement', 'exit_agreement']).optional(),
    /** The agreement's reference, such as `DPA-2027-014`. */
    lawfulBasisRef: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/)
      .optional(),
  })
  .refine((body) => (body.lawfulBasis === undefined) === (body.lawfulBasisRef === undefined), {
    message: 'a lawful basis comes with its reference',
  })
  .refine((body) => !body.includePersonalData || body.lawfulBasis !== undefined, {
    message: 'student personal data needs a recorded lawful basis',
  });

/** The outcome of a step: the checklist after it and how many records changed. */
export const OffboardingStepResultSchema = z.strictObject({
  offboarding: OffboardingSchema,
  changed: z.number().int().min(0),
});

/** What the second approver checks before approving an offboarding export. */
export const OffboardingExportDetailsSchema = z.strictObject({
  exportId: UUID,
  tenantId: UUID,
  status: z.string().max(32),
  requestedBy: UUID,
  /** The person HQ verified to receive it. */
  recipientPersonId: UUID.nullable(),
  containsPersonalData: z.boolean(),
  lawfulBasis: z.enum(['data_processing_agreement', 'exit_agreement']).nullable(),
  lawfulBasisRef: z.string().max(64).nullable(),
  subjectCount: z.number().int().min(0),
  rowCount: z.number().int().min(0),
});

/** Path of the recipient's routes on one offboarding export. */
export const OffboardingExportParamsSchema = z.strictObject({ exportId: UUID });

/** A five-minute, single-use download link for the export's recipient. */
export const OffboardingExportLinkSchema = z.strictObject({
  url: z.string().max(512),
  expiresAt: z.iso.datetime(),
});

/** Query of GET /v1/offboarding-exports/{exportId}/file. */
export const OffboardingExportFileQuerySchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/** The downloaded package: formula-safe CSV. */
export const OffboardingExportFileSchema = z.strictObject({
  fileName: z.string().max(128),
  contentType: z.literal('text/csv'),
  csv: z.string().max(5242880),
});

/** A checklist step that records evidence. */
export type OffboardingStep = z.infer<typeof OffboardingStepSchema>;
/** One evidence row. */
export type OffboardingEvidence = z.infer<typeof OffboardingEvidenceSchema>;
/** The termination checklist with its evidence. */
export type Offboarding = z.infer<typeof OffboardingSchema>;
/** Path of the offboarding routes. */
export type OffboardingParams = z.infer<typeof OffboardingParamsSchema>;
/** Body of a step route. */
export type OffboardingStepRequest = z.infer<typeof OffboardingStepRequestSchema>;
/** Body of the export request. */
export type RequestOffboardingExportRequest = z.infer<typeof RequestOffboardingExportRequestSchema>;
/** The outcome of a step. */
export type OffboardingStepResult = z.infer<typeof OffboardingStepResultSchema>;
/** Path of the recipient's routes. */
export type OffboardingExportParams = z.infer<typeof OffboardingExportParamsSchema>;
/** What the second approver checks. */
export type OffboardingExportDetails = z.infer<typeof OffboardingExportDetailsSchema>;
/** A download link. */
export type OffboardingExportLink = z.infer<typeof OffboardingExportLinkSchema>;
/** Query of a download. */
export type OffboardingExportFileQuery = z.infer<typeof OffboardingExportFileQuerySchema>;
/** The downloaded package. */
export type OffboardingExportFile = z.infer<typeof OffboardingExportFileSchema>;
