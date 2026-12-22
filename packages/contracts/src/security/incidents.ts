import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The affected-tenant query (Milestone 1 task 48; TEN-07, SEC-12; runbook
// docs/runbooks/incident-response.md). During an incident the HQ security
// auditor lists the tenants whose audit streams hold events matching the
// incident, so HQ can disclose it to them. Inputs are IDs and codes only;
// the answer holds tenant IDs, counts and times, never personal data.

const UUID = z.uuid();

/** The incident reference, for example `inc-2026-001`: recorded on the audit event. */
export const IncidentRefSchema = z.string().regex(/^inc-[0-9]{4}-[0-9]{3,6}$/);

/** An audit action or the start of one, for example `core.file` (dot-separated codes). */
export const AuditActionPrefixSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,5}$/)
  .max(120);

/** The selectors that tie audit events to an incident; at least one is required. */
const SELECTOR_KEYS = [
  'actorId',
  'actorSessionId',
  'roleGrantId',
  'requestId',
  'correlationId',
  'targetId',
  'subjectPersonId',
  'actionPrefix',
] as const;

/** Query of GET /v1/security/incidents/affected-tenants. */
export const AffectedTenantsQuerySchema = PageQuerySchema.extend({
  incidentRef: IncidentRefSchema,
  /** Start of the incident window (inclusive), UTC. */
  from: z.iso.datetime(),
  /** End of the incident window (exclusive), UTC. */
  to: z.iso.datetime(),
  actorId: UUID.optional(),
  actorSessionId: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
  roleGrantId: UUID.optional(),
  requestId: UUID.optional(),
  correlationId: UUID.optional(),
  targetId: UUID.optional(),
  subjectPersonId: UUID.optional(),
  actionPrefix: AuditActionPrefixSchema.optional(),
}).refine((query) => SELECTOR_KEYS.some((key) => query[key] !== undefined), {
  message: 'name at least one selector',
  path: ['actorId'],
});

/** One tenant touched by the incident's events. */
export const AffectedTenantSchema = z.strictObject({
  tenantId: UUID,
  /** Matching events on the tenant's stream or naming it as their target. */
  eventCount: z.number().int().min(1),
  /**
   * Distinct people those events are about (a count, never their IDs). For
   * a tenant named only as a target, these may be people of the stream's
   * tenant: the privacy lead checks before a notice states the number.
   */
  personCount: z.number().int().min(0),
  firstOccurredAt: z.iso.datetime(),
  lastOccurredAt: z.iso.datetime(),
});

/** A page of affected tenants, ordered by tenant id. */
export const AffectedTenantPageSchema = pageSchema(AffectedTenantSchema);

/** Query of the affected-tenant route. */
export type AffectedTenantsQuery = z.infer<typeof AffectedTenantsQuerySchema>;
/** One affected tenant. */
export type AffectedTenant = z.infer<typeof AffectedTenantSchema>;
/** A page of affected tenants. */
export type AffectedTenantPage = z.infer<typeof AffectedTenantPageSchema>;
