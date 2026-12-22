import type { CallerAccess } from '../../../../platform/index.js';

// The rules of the affected-tenant query (Milestone 1 task 48; TEN-07,
// TEN-05, SEC-12; threat model AUD-6; decision log 2026-12-22). During an
// incident the security auditor lists the tenants whose audit streams hold
// matching events, so HQ can disclose the incident to them. The query reads
// across tenants, so it opens only for the one role built for it and only
// over a bounded window.

/**
 * The permission the route checks and the scope rule requires. Only
 * `security_auditor` holds it (role catalog; a unit test pins that).
 */
export const INCIDENT_QUERY_PERMISSION = 'audit.event.read';

/** The longest window one query may cover (purpose-bound HQ access, TEN-05). */
export const MAX_INCIDENT_WINDOW_DAYS = 92;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fixed refusal codes of the query (never a value from the request). */
export type IncidentQueryErrorCode =
  'security.not_incident_auditor' | 'security.window_invalid' | 'security.window_too_long';

/** A refused affected-tenant query. */
export class IncidentQueryError extends Error {
  override readonly name = 'IncidentQueryError';

  constructor(readonly code: IncidentQueryErrorCode) {
    super(code);
  }
}

/** What the query may read, and the grant that allows it (recorded on its audit event). */
export interface IncidentAuditScope {
  readonly tenantIds: readonly string[];
  readonly grantId: string;
}

/**
 * The tenants the query may read: the caller's server-loaded scope, but only
 * when they hold a current, standard grant on the HQ tenant itself whose
 * role holds `audit.event.read` and inherits down, without object scope.
 * That grant puts the whole tenant tree in the loaded scope (D3), so the
 * scope is every tenant HQ oversees. A break-glass grant never qualifies:
 * it covers only its own tenant (TEN-05). Anything else fails closed.
 * @param access From the policy guard (loadCallerAccess), never from the request.
 * @param hqTenantId The fixed HQ tenant id.
 * @param now The clock, injected.
 */
export function incidentAuditScope(
  access: CallerAccess,
  hqTenantId: string,
  now: Date,
): IncidentAuditScope {
  const at = now.getTime();
  const qualifying = access.grants.find(
    (grant) =>
      grant.tenantId === hqTenantId &&
      grant.scopeObjectId === null &&
      grant.kind === 'standard' &&
      grant.status === 'approved' &&
      grant.revokedAt === null &&
      grant.validFrom.getTime() <= at &&
      (grant.validTo === null || grant.validTo.getTime() > at) &&
      grant.role.inheritsDown &&
      grant.role.permissions.includes(INCIDENT_QUERY_PERMISSION),
  );
  if (qualifying === undefined || !access.tenantIds.includes(hqTenantId)) {
    throw new IncidentQueryError('security.not_incident_auditor');
  }
  return { tenantIds: access.tenantIds, grantId: qualifying.id };
}

/**
 * Checks the incident window `[from, to)`: it starts before it ends, does not
 * start in the future, and is at most MAX_INCIDENT_WINDOW_DAYS long, so one
 * query never sweeps the whole log.
 */
export function checkIncidentWindow(from: Date, to: Date, now: Date): void {
  if (!(from.getTime() < to.getTime()) || from.getTime() > now.getTime()) {
    throw new IncidentQueryError('security.window_invalid');
  }
  if (to.getTime() - from.getTime() > MAX_INCIDENT_WINDOW_DAYS * DAY_MS) {
    throw new IncidentQueryError('security.window_too_long');
  }
}
