import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Duplicate-person detection: the HQ review queue (Milestone 1 task 25;
// SRS "global student identity"; database design D14, D23; decision log
// 2026-12-23).
//
// When an applicant submits, the server compares a keyed HMAC of their
// normalised name and date of birth with every other person's. A match is
// flagged to HQ, never refused and never shown to the applicant or to any
// franchise. HQ admissions officers (`admissions.duplicate_person.review`)
// work the queue; every answer holds IDs and codes only:
//
// - GET  /v1/duplicate-persons                    the queue, newest first.
// - GET  /v1/duplicate-persons/{flagId}           one flag with its timeline.
// - POST /v1/duplicate-persons/{flagId}/keep-separate   the two are different people.
// - POST /v1/duplicate-persons/{flagId}/link            propose that they are one person.
// - POST /v1/duplicate-persons/{flagId}/link-approval   a second officer approves the
//   link (never its proposer; step-up required).
// - POST /v1/duplicate-persons/{flagId}/link-rejection  reject (or withdraw) a proposal.
// - POST /v1/duplicate-persons/{flagId}/reopen          reverse a decision by a new
//   record (step-up required).
//
// Every step sends the `rowVersion` it read (409 `admissions.version_conflict`
// on an older one) and an Idempotency-Key.

const UUID = z.uuid();

/**
 * Where a flag stands: `open` waits for review, `link_proposed` waits for
 * a second officer, `kept_separate` and `linked` are decisions that a
 * `reopen` can reverse.
 */
export const DuplicatePersonStatusSchema = z.enum([
  'open',
  'link_proposed',
  'kept_separate',
  'linked',
]);

/** One flag in the HQ queue: two person IDs that matched, never their data. */
export const DuplicatePersonFlagSchema = z.strictObject({
  id: UUID,
  /** The person whose submission found the match. */
  personId: UUID,
  /** The person they matched. */
  otherPersonId: UUID,
  /** The submitted application that found it. */
  applicationId: UUID,
  status: DuplicatePersonStatusSchema,
  /** The officer who proposed the link (while proposed, and once linked). */
  proposedBy: UUID.nullable(),
  proposedAt: z.iso.datetime().nullable(),
  /** The officer who kept them separate, or the second officer who approved the link. */
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  rowVersion: z.int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** One step of a flag's timeline. `system` raised the flag; every decision is a person's. */
export const DuplicatePersonEventSchema = z.strictObject({
  fromStatus: DuplicatePersonStatusSchema.nullable(),
  toStatus: DuplicatePersonStatusSchema,
  actorType: z.enum(['system', 'person']),
  actorId: UUID.nullable(),
  createdAt: z.iso.datetime(),
});

/**
 * An open request to release a `linked` flag (Milestone 1 task 28c; owner
 * decision 2026-12-24): a second, different HQ officer completes it.
 */
export const DuplicateLinkReleaseSchema = z.strictObject({
  id: UUID,
  /** `reopen` a linked flag, or `keep_separate` a link released before. */
  action: z.enum(['reopen', 'keep_separate']),
  requestedBy: UUID,
  requestedAt: z.iso.datetime(),
});

/** One flag with its timeline (GET /v1/duplicate-persons/{flagId}). */
export const DuplicatePersonFlagDetailSchema = DuplicatePersonFlagSchema.extend({
  events: z.array(DuplicatePersonEventSchema).max(1000),
  /** The open release request of a linked flag, if any (task 28c). */
  linkRelease: DuplicateLinkReleaseSchema.nullable(),
});

/** A page of flags. */
export const DuplicatePersonFlagPageSchema = pageSchema(DuplicatePersonFlagSchema);

/** Query of GET /v1/duplicate-persons (newest first, keyset pages). */
export const ListDuplicatePersonsQuerySchema = PageQuerySchema.extend({
  status: DuplicatePersonStatusSchema.optional(),
});

/** Path of the routes on one flag. */
export const DuplicatePersonParamsSchema = z.strictObject({ flagId: UUID });

/** Path of the routes on one release of a flag (task 28c). */
export const DuplicateLinkReleaseParamsSchema = z.strictObject({ flagId: UUID, releaseId: UUID });

/** Body of every step on a flag: the row version it was read at. */
export const DecideDuplicatePersonRequestSchema = z.strictObject({
  rowVersion: z.int().min(1),
});

/** Where a flag stands. */
export type DuplicatePersonStatus = z.infer<typeof DuplicatePersonStatusSchema>;
/** One flag in the HQ queue. */
export type DuplicatePersonFlag = z.infer<typeof DuplicatePersonFlagSchema>;
/** One step of a flag's timeline. */
export type DuplicatePersonEvent = z.infer<typeof DuplicatePersonEventSchema>;
/** One flag with its timeline. */
export type DuplicatePersonFlagDetail = z.infer<typeof DuplicatePersonFlagDetailSchema>;
/** A page of flags. */
export type DuplicatePersonFlagPage = z.infer<typeof DuplicatePersonFlagPageSchema>;
/** Query of GET /v1/duplicate-persons. */
export type ListDuplicatePersonsQuery = z.infer<typeof ListDuplicatePersonsQuerySchema>;
/** Body of every step on a flag. */
export type DecideDuplicatePersonRequest = z.infer<typeof DecideDuplicatePersonRequestSchema>;
/** An open release request of a linked flag. */
export type DuplicateLinkRelease = z.infer<typeof DuplicateLinkReleaseSchema>;
