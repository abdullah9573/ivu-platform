import { NotFoundException } from '@nestjs/common';
import type { Lead } from '@ivu/contracts';
import {
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import { auditRoute } from '../../shared/application/admissions-common.js';
import { databaseRefusal } from './lead-errors.js';

// The franchise lead paths (Milestone 1 task 23; SRS OPS-02; database design
// D3, D9, D14; data model 2.3, 2.6, 3.2; threat model PG-12).
//
// - Create: first, in its own core transaction (D9), the franchise must be
//   allowed to recruit (FMS-08, task 15) and the caller's membership is
//   read (the assigned counsellor). The contact data is encrypted under a
//   new per-lead data key, with `lead_email` / `lead_phone` blind indexes
//   that never equal a person's. Then, in one transaction with the
//   module's idempotency key: the lead, its consent event
//   (privacy.consent_events, subject_type `lead`; a lead without consent is
//   never stored) and the audit event. The admissions-privacy transaction
//   is the D9 exception of decision log 2026-12-22.
//   A lead past the tenant's daily limit (HQ's setting, else 500; task
//   23b) is refused by the lead guard with 429 and audited in its own
//   transaction with the count and the limit only.
// - Steps: `contacted` (records the first-contact evidence), `qualified`,
//   `lost`; the database guard has the same table.
// - Duplicate check: admissions.check_duplicate_lead() takes only the
//   caller's own lead and answers `none` or `duplicate` plus a dispute id.
//   A refused check (rate limit, daily cap) is audited in its own
//   transaction and answered 429; a check soon after the lead's creation
//   raises the create-then-check alert (PG-12).
//
// The tenant is the path's, checked by the policy guard against OpenFGA;
// the transaction scope is that one tenant only (TEN-01). Another tenant's
// lead id answers 404 (API-2). Names are decrypted per request for the
// caller (metered per person); the email is never returned.
//
// This file holds the callers, their transaction context and the audit
// events; each use case has its own file next to it.

/** The consent purpose of a lead: being contacted about the programs they asked about. */
export const LEAD_CONTACT_PURPOSE = 'recruitment_contact';

/** The signed-in staff member and their server-side scope. */
export interface LeadCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** What every lead write needs from the request, all from the server side. */
export interface LeadWrite {
  readonly caller: LeadCaller;
  /** The franchise the route names. */
  readonly tenantId: string;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
}

/** A lead written or replayed, re-read in the caller's scope. */
export interface LeadOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly lead: Lead;
}

/** The transaction context of a lead route: the path's tenant only. */
export function leadContext(caller: LeadCaller, tenantId: string): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule
  // even if a route were wired without it.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/** Writes one audit event about a lead on the tenant's stream, IDs and codes only. */
export async function auditLead(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly outcome?: 'success' | 'denied';
    readonly reasonCode?: string;
    readonly severity?: 'info' | 'medium';
    readonly leadId: string;
    readonly route: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action: input.action,
    outcome: input.outcome ?? 'success',
    severity: input.severity ?? 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target: { type: 'admissions.lead', id: input.leadId, tenantId: input.tenantId },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

/**
 * The reason code of a duplicate check refused at its limit (rate limit or
 * daily cap: SQLSTATE 54000 with an `admissions.` prefix), else undefined.
 */
export function checkRefusalReason(error: unknown): string | undefined {
  const refusal = databaseRefusal(error);
  if (refusal?.sqlState !== '54000' || refusal.prefix === undefined) return undefined;
  return refusal.prefix.slice('admissions.'.length);
}

/** Audits a refused duplicate check: denied, medium severity (PG-12). */
export function auditCheckRefused(
  tx: ContextTransaction,
  request: LeadWrite,
  leadId: string,
  reasonCode: string,
): Promise<void> {
  return auditLead(tx, {
    tenantId: request.tenantId,
    personId: request.caller.personId,
    action: 'admissions.lead.duplicate_check_refused',
    outcome: 'denied',
    reasonCode,
    severity: 'medium',
    leadId,
    route: auditRoute(request.idempotency),
  });
}
