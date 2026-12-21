import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';
import { ReasonCodeSchema } from './staff.js';

// Two-person removal of HQ privileged holders (Milestone 1 task 4; decision
// log 2026-12-19, owner decision "removing HQ privileged holders"; OPS-05,
// SEC-02; threat model IDN-4, IDN-10, TOP-5, TOP-6). The routes act on the
// HQ tenant only, so they sit at `/v1/privileged-removals` and the server
// fixes the tenant (never taken from the request):
//
// - POST /v1/privileged-removals: a holder of `core.person.offboard` on HQ
//   asks for the removal of a person holding an HQ privileged role; the
//   person is signed out at once and every security auditor is told;
// - POST .../{requestId}/approve: a second person holding `privacy_officer`
//   or `security_auditor` (never the requester or the target, no role
//   conflict, fresh security-key sign-in) approves: the grants are revoked,
//   the accounts locked and the memberships ended;
// - POST .../{requestId}/reject: the same people refuse instead;
// - POST .../{requestId}/confirm-suspension: for a suspected takeover of an
//   approver, a second approver confirms that the target's grants stop;
// - GET /v1/privileged-removals and .../{requestId}: every request for an
//   approver, the caller's own for an HQ staff administrator.
//
// Request schemas are strict: a field that would set the requester, the
// approver, a status or a tenant is refused with 400. Responses carry IDs
// and codes only, never a name or an email.

const UUID = z.uuid();

/** Path of the routes on one removal request. */
export const PrivilegedRemovalParamsSchema = z.strictObject({ requestId: UUID });

/** Body of POST /v1/privileged-removals. */
export const RequestPrivilegedRemovalRequestSchema = z.strictObject({
  personId: UUID,
  /** A code such as `left_hq` or `suspected_takeover`: no free text (AUD-5). */
  reasonCode: ReasonCodeSchema,
});

/**
 * State of a removal request. A pending request that nobody decided within
 * 24 hours reads as `expired` and does nothing.
 */
export const PrivilegedRemovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

/** A removal request as HQ staff administrators and approvers see it. */
export const PrivilegedRemovalSchema = z.strictObject({
  id: UUID,
  /** The HQ privileged holder to remove. */
  personId: UUID,
  requestedBy: UUID,
  reasonCode: ReasonCodeSchema,
  status: PrivilegedRemovalStatusSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  decidedBy: UUID.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  /**
   * Why a request was closed without a decider: `requester_removed` when the
   * approval of the requester's own removal closed it.
   */
  decisionReason: z.enum(['requester_removed']).nullable(),
  /**
   * A suspected takeover of an approver (privacy officer or security
   * auditor): the target's grants are suspended only once a second approver
   * confirms (POST .../{requestId}/confirm-suspension).
   */
  suspensionNeedsConfirmation: z.boolean(),
  suspensionConfirmedBy: UUID.nullable(),
  suspensionConfirmedAt: z.iso.datetime().nullable(),
});

/** Query of GET /v1/privileged-removals (oldest first, keyset pages). */
export const ListPrivilegedRemovalsQuerySchema = PageQuerySchema;

/** A page of removal requests. */
export const PrivilegedRemovalPageSchema = pageSchema(PrivilegedRemovalSchema);

/** Body of POST /v1/privileged-removals. */
export type RequestPrivilegedRemovalRequest = z.infer<typeof RequestPrivilegedRemovalRequestSchema>;
/** State of a removal request. */
export type PrivilegedRemovalStatus = z.infer<typeof PrivilegedRemovalStatusSchema>;
/** A removal request. */
export type PrivilegedRemoval = z.infer<typeof PrivilegedRemovalSchema>;
/** Query of GET /v1/privileged-removals. */
export type ListPrivilegedRemovalsQuery = z.infer<typeof ListPrivilegedRemovalsQuerySchema>;
/** A page of removal requests. */
export type PrivilegedRemovalPage = z.infer<typeof PrivilegedRemovalPageSchema>;
