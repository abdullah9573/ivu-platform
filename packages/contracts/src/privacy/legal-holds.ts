import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// Legal holds (Milestone 1 task 46; SRS SEC-08; data model 2.3). A hold on
// a person stops every erasure of their data and every retention purge of
// it; a hold on a tenant stops every retention purge of its rows. Only a
// privacy officer (`privacy.legal_hold.manage` on HQ) places one; removing
// it takes two officers: one asks (`release-request`), a different one
// releases, and neither is the held person.
//
// - GET /v1/legal-holds, GET .../{holdId}
// - POST /v1/legal-holds: place a hold
// - POST .../{holdId}/release-request: ask for the release
// - POST .../{holdId}/release-request/cancel: withdraw or refuse the ask
// - POST .../{holdId}/release: the second officer releases

const UUID = z.uuid();
const CODE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** What a hold covers. */
export const LegalHoldScopeSchema = z.enum(['person', 'tenant']);

/** Where a hold stands. */
export const LegalHoldStatusSchema = z.enum(['active', 'release_requested', 'released']);

/** Body of POST /v1/legal-holds. */
export const PlaceLegalHoldRequestSchema = z.strictObject({
  scopeType: LegalHoldScopeSchema,
  scopeId: UUID,
  reasonCode: CODE,
  /** The legal matter's own reference: a code, never a name. */
  caseReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/),
});

/** Body of POST /v1/legal-holds/{holdId}/release-request. */
export const RequestLegalHoldReleaseRequestSchema = z.strictObject({ reasonCode: CODE });

/** Path of the routes on one hold. */
export const LegalHoldParamsSchema = z.strictObject({ holdId: UUID });

/** Query of GET /v1/legal-holds (newest first). */
export const ListLegalHoldsQuerySchema = PageQuerySchema.extend({
  status: LegalHoldStatusSchema.optional(),
});

/** A legal hold. */
export const LegalHoldSchema = z.strictObject({
  id: UUID,
  scopeType: LegalHoldScopeSchema,
  scopeId: UUID,
  reasonCode: CODE,
  caseReference: z.string(),
  status: LegalHoldStatusSchema,
  placedBy: UUID,
  placedAt: z.iso.datetime(),
  releaseRequestedBy: UUID.nullable(),
  releaseRequestedAt: z.iso.datetime().nullable(),
  releaseReasonCode: CODE.nullable(),
  releasedBy: UUID.nullable(),
  releasedAt: z.iso.datetime().nullable(),
  rowVersion: z.int().min(1),
});

/** A page of holds. */
export const LegalHoldPageSchema = pageSchema(LegalHoldSchema);

export type LegalHoldScope = z.infer<typeof LegalHoldScopeSchema>;
export type LegalHoldStatus = z.infer<typeof LegalHoldStatusSchema>;
export type PlaceLegalHoldRequest = z.infer<typeof PlaceLegalHoldRequestSchema>;
export type RequestLegalHoldReleaseRequest = z.infer<typeof RequestLegalHoldReleaseRequestSchema>;
export type ListLegalHoldsQuery = z.infer<typeof ListLegalHoldsQuerySchema>;
export type LegalHold = z.infer<typeof LegalHoldSchema>;
export type LegalHoldPage = z.infer<typeof LegalHoldPageSchema>;
