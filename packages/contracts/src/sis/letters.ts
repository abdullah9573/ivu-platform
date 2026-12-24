import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Enrolment letters (Milestone 1 task 58; SRS CMS-SIS-06, CMS-AWARD-03 as
// the model of the public check). A student asks for a letter about one of
// their own active program enrollments (`sis.letter.request`, self rule); a
// registrar who is not that student approves it (`sis.letter.approve`, HQ,
// fresh step-up) and the server generates the letter from the record; it
// states verified facts only and carries a verification reference that a
// third party checks on a public route (valid, revoked or unknown, nothing
// else). Request schemas are strict: the student, the facts, the actors and
// the times come from the server, never from the body (threat model API-1).

const UUID = z.uuid();
const CIVIL_DATE = z.iso.date();
const INSTANT = z.iso.datetime({ offset: true });

/** What the student needs the letter for: a code, never free text. */
export const LetterPurposeSchema = z.enum(['visa', 'employment', 'banking', 'education', 'other']);

/** The steps of a letter. */
export const LetterStatusSchema = z.enum(['requested', 'issued', 'rejected', 'revoked']);

/** Why a registrar rejects a request. */
export const LetterRejectReasonSchema = z.enum([
  'not_enrolled',
  'record_mismatch',
  'duplicate_request',
  'other',
]);

/** Why a registrar revokes an issued letter. */
export const LetterRevokeReasonSchema = z.enum([
  'issued_in_error',
  'record_changed',
  'student_request',
  'other',
]);

/** Body of POST /v1/students/me/enrolment-letters (with an Idempotency-Key header). */
export const RequestLetterRequestSchema = z.strictObject({
  programEnrollmentId: UUID,
  purpose: LetterPurposeSchema,
});

/**
 * The state of an issued letter's generated file: `checking` until the
 * worker's checks (size, hash, malware scan, type) end, then `available` or
 * `rejected` (the registrar then revokes it with `issued_in_error` and the
 * student asks again); null for a letter without a file.
 */
export const LetterFileStateSchema = z.enum(['checking', 'available', 'rejected']);

/** One of the student's own letters. */
export const OwnLetterSchema = z.strictObject({
  id: UUID,
  programEnrollmentId: UUID,
  purpose: LetterPurposeSchema,
  status: LetterStatusSchema,
  requestedAt: INSTANT,
  decidedAt: INSTANT.nullable(),
  issuedOn: CIVIL_DATE.nullable(),
  rejectReason: LetterRejectReasonSchema.nullable(),
  revokedAt: INSTANT.nullable(),
  /** True once the issued letter's file passed the checks and can be downloaded. */
  downloadable: z.boolean(),
  fileState: LetterFileStateSchema.nullable(),
});

/** The student's own letters, newest first (at most 100). */
export const OwnLetterListSchema = z.strictObject({
  items: z.array(OwnLetterSchema).max(100),
});

/** Path of one of the student's own letters, and of one letter for the registrar. */
export const LetterParamsSchema = z.strictObject({ letterId: UUID });

/** A short-lived link to an issued letter (a presigned GET of the checked file). */
export const LetterDownloadSchema = z.strictObject({
  url: z.url(),
  expiresAt: INSTANT,
});

/**
 * The verified facts a letter states: the program, its version and length,
 * the qualification level and delivery mode, the awarding body exactly as
 * the program authorization words it, the start date and the issue date. A
 * letter never states accreditation, recognition or grades.
 */
export const LetterFactsSchema = z.strictObject({
  studentNumber: z.string(),
  programCode: z.string(),
  programName: z.string(),
  programVersionNo: z.number().int().min(1),
  qualificationLevel: z.enum(['ug', 'pg', 'ce', 'micro']),
  awardingBody: z.string(),
  deliveryMode: z.enum(['online', 'support_centre', 'hybrid']),
  startedOn: CIVIL_DATE,
  durationMonths: z.number().int().min(1),
  issuedOn: CIVIL_DATE,
});

/** Query of the registrar's queue. */
export const LetterQueueQuerySchema = PageQuerySchema.extend({
  status: LetterStatusSchema.default('requested'),
});

/** One letter in the registrar's queue (no name: the number identifies the student). */
export const LetterQueueItemSchema = z.strictObject({
  id: UUID,
  studentId: UUID,
  studentNumber: z.string(),
  programEnrollmentId: UUID,
  purpose: LetterPurposeSchema,
  status: LetterStatusSchema,
  requestedAt: INSTANT,
  decidedAt: INSTANT.nullable(),
  issuedOn: CIVIL_DATE.nullable(),
  rowVersion: z.number().int().min(1),
});

/** A page of the registrar's queue. */
export const LetterQueuePageSchema = pageSchema(LetterQueueItemSchema);

/**
 * One letter for the registrar: for a request, the facts the letter would
 * state today (null when the enrollment is no longer active) and the
 * student's name from their record; for an issued or revoked letter, the
 * facts it states.
 */
export const RegistrarLetterSchema = z.strictObject({
  id: UUID,
  studentId: UUID,
  programEnrollmentId: UUID,
  purpose: LetterPurposeSchema,
  status: LetterStatusSchema,
  requestedAt: INSTANT,
  decidedBy: UUID.nullable(),
  decidedAt: INSTANT.nullable(),
  rejectReason: LetterRejectReasonSchema.nullable(),
  revokedAt: INSTANT.nullable(),
  revokeReason: LetterRevokeReasonSchema.nullable(),
  rowVersion: z.number().int().min(1),
  studentName: z.string().nullable(),
  facts: LetterFactsSchema.nullable(),
  fileState: LetterFileStateSchema.nullable(),
});

/** Body of an approval (with an Idempotency-Key header and a fresh step-up). */
export const ApproveLetterRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1),
});

/** Body of a rejection. */
export const RejectLetterRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1),
  reason: LetterRejectReasonSchema,
});

/** Body of a revocation (fresh step-up). */
export const RevokeLetterRequestSchema = z.strictObject({
  rowVersion: z.number().int().min(1),
  reason: LetterRevokeReasonSchema,
});

/**
 * A verification reference as printed on a letter: `IVU-` and 26 Crockford
 * base32 characters (130 random bits) in groups; spaces and lower case are
 * accepted and normalized by the server.
 */
export const LetterReferenceSchema = z
  .string()
  .min(20)
  .max(64)
  .regex(/^[A-Za-z0-9 -]+$/);

/** Body of POST /v1/enrolment-letter-verifications (public). */
export const VerifyLetterRequestSchema = z.strictObject({
  reference: LetterReferenceSchema,
});

/** Answer of the public check: nothing about the student or the letter. */
export const LetterVerificationSchema = z.strictObject({
  status: z.enum(['valid', 'revoked', 'unknown']),
});

/** One of the student's own letters. */
export type OwnLetter = z.infer<typeof OwnLetterSchema>;
/** The student's own letters. */
export type OwnLetterList = z.infer<typeof OwnLetterListSchema>;
/** The facts a letter states. */
export type LetterFacts = z.infer<typeof LetterFactsSchema>;
/** One letter for the registrar. */
export type RegistrarLetter = z.infer<typeof RegistrarLetterSchema>;
/** A page of the registrar's queue. */
export type LetterQueuePage = z.infer<typeof LetterQueuePageSchema>;
/** A letter purpose. */
export type LetterPurpose = z.infer<typeof LetterPurposeSchema>;
/** A letter status. */
export type LetterStatus = z.infer<typeof LetterStatusSchema>;
/** Body of a letter request. */
export type RequestLetterRequest = z.infer<typeof RequestLetterRequestSchema>;
/** Body of a rejection. */
export type RejectLetterRequest = z.infer<typeof RejectLetterRequestSchema>;
/** Body of a revocation. */
export type RevokeLetterRequest = z.infer<typeof RevokeLetterRequestSchema>;
/** A short-lived letter link. */
export type LetterDownload = z.infer<typeof LetterDownloadSchema>;
/** The public check's answer. */
export type LetterVerification = z.infer<typeof LetterVerificationSchema>;
