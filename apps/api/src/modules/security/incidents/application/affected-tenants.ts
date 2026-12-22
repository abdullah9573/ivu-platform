import {
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
  type HttpException,
} from '@nestjs/common';
import type { AffectedTenant, AffectedTenantsQuery } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  getCorrelationId,
  withTransactionContext,
  writeAuditEvent,
  type CallerAccess,
  type Database,
} from '../../../../platform/index.js';
import {
  IncidentQueryError,
  checkIncidentWindow,
  incidentAuditScope,
} from '../domain/incident-query.js';

// The affected-tenant query over the audit log (Milestone 1 task 48; TEN-07,
// TEN-05, SEC-12; database design D3, D9, D12, D17; threat model AUD-5,
// AUD-6; runbook docs/runbooks/incident-response.md).
//
// Three steps, each in its own transaction (D9: one module schema each):
// 1. the scope rule (domain/incident-query.ts) on the caller's
//    server-loaded access: only an HQ security auditor; anything else is
//    refused before any read, and that refusal is audited (outcome denied);
// 2. the read, as app_audit_reader (the only role that may SELECT
//    audit.events) on its read-only pool, under RLS in that scope, never
//    all-tenant scope: the policy events_select_reader limits it to the
//    caller's tenants;
// 3. the audit event of the read itself, on the HQ stream through the self
//    policy. The answer leaves only after that event is committed: an
//    unaudited read never reaches the caller (fail closed).
//
// Output is tenant IDs, counts and times only: no person IDs, no event
// contents (AUD-5). A tenant named only as an event's target is counted too
// (an HQ action on a franchise lands on the HQ stream), but only when it is
// in the caller's scope.

const logger = new Logger('SecurityIncidents');

/** Statement timeout of the read: incident response must not hold a connection long. */
export const AFFECTED_TENANTS_TIMEOUT_MS = 15_000;

/** The caller as the guards established it. */
export interface IncidentCaller {
  readonly personId: string;
  /** The Keycloak session id (`sid`), recorded on the audit event; '' when absent. */
  readonly sessionId: string;
  readonly access: CallerAccess;
}

/** The database pools of the query. */
export interface AffectedTenantsDatabases {
  /** The app_audit_reader read pool, or undefined when the API has no audit reader login. */
  readonly auditReader: Database | undefined;
  /** The app_api writer, for the audit event. */
  readonly api: Database;
}

/** One page of the answer. */
export interface AffectedTenantsResult {
  readonly items: readonly AffectedTenant[];
  /** The last tenant id of a full page, for the next page; null at the end. */
  readonly lastTenantId: string | null;
}

interface AffectedRow extends Record<string, unknown> {
  tenant_id: string;
  event_count: string;
  person_count: string;
  first_ms: number;
  last_ms: number;
}

function problem(error: IncidentQueryError): HttpException {
  return error.code === 'security.not_incident_auditor'
    ? new ForbiddenException({ code: error.code })
    : new UnprocessableEntityException({ code: error.code });
}

/**
 * The contract accepts upper-case UUIDs; the audit details accept only the
 * lower-case form (D12), so every id selector is lower-cased once here.
 */
function lowerCaseIds(query: AffectedTenantsQuery): AffectedTenantsQuery {
  const lower = (value: string | undefined): string | undefined => value?.toLowerCase();
  return {
    ...query,
    ...(query.actorId === undefined ? {} : { actorId: lower(query.actorId) }),
    ...(query.roleGrantId === undefined ? {} : { roleGrantId: lower(query.roleGrantId) }),
    ...(query.requestId === undefined ? {} : { requestId: lower(query.requestId) }),
    ...(query.correlationId === undefined ? {} : { correlationId: lower(query.correlationId) }),
    ...(query.targetId === undefined ? {} : { targetId: lower(query.targetId) }),
    ...(query.subjectPersonId === undefined
      ? {}
      : { subjectPersonId: lower(query.subjectPersonId) }),
  };
}

/** A count from PostgreSQL (bigint as text) as a safe integer. */
function count(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError('count out of range');
  return parsed;
}

/**
 * Lists the tenants touched by audit events that match the incident's
 * selectors in the window, one keyset page at a time, and audits the run.
 * @param query The validated query (strict contract: IDs and codes only).
 * @param afterTenantId The decoded page cursor, if any.
 * @param now The clock, injected.
 */
export async function findAffectedTenants(
  databases: AffectedTenantsDatabases,
  caller: IncidentCaller,
  rawQuery: AffectedTenantsQuery,
  afterTenantId: string | undefined,
  now: Date,
): Promise<AffectedTenantsResult> {
  const query = lowerCaseIds(rawQuery);
  const from = new Date(query.from);
  const to = new Date(query.to);
  let scope;
  try {
    scope = incidentAuditScope(caller.access, HQ_TENANT_ID, now);
  } catch (error) {
    if (!(error instanceof IncidentQueryError)) throw error;
    // A caller the guard let through (for example an HQ break-glass or
    // delegation grant of the role) but the scope rule refuses: the refusal
    // is audited with the incident reference before the 403 (AUD-4).
    await auditRefusal(databases.api, caller, query, now);
    throw problem(error);
  }
  try {
    checkIncidentWindow(from, to, now);
  } catch (error) {
    if (error instanceof IncidentQueryError) throw problem(error);
    throw error;
  }
  if (databases.auditReader === undefined) {
    throw new ServiceUnavailableException({ code: 'security.audit_reader_unavailable' });
  }

  const tenantArray = `{${scope.tenantIds.join(',')}}`;
  const rows = await withTransactionContext(
    databases.auditReader,
    { tenantIds: scope.tenantIds, personId: caller.personId, scopeAll: false },
    async (tx) =>
      (
        await tx.execute<AffectedRow>(sql`
          WITH matched AS (
            SELECT e.tenant_id, e.target_tenant_id, e.subject_person_id, e.occurred_at
              FROM audit.events e
             WHERE e.occurred_at >= ${from.toISOString()}::timestamptz
               AND e.occurred_at < ${to.toISOString()}::timestamptz
               AND (${query.actorId ?? null}::uuid IS NULL OR e.actor_id = ${query.actorId ?? null}::uuid)
               AND (${query.actorSessionId ?? null}::text IS NULL
                    OR e.actor_session_id = ${query.actorSessionId ?? null}::text)
               AND (${query.roleGrantId ?? null}::uuid IS NULL
                    OR e.role_grant_id = ${query.roleGrantId ?? null}::uuid)
               AND (${query.requestId ?? null}::uuid IS NULL
                    OR e.request_id = ${query.requestId ?? null}::uuid)
               AND (${query.correlationId ?? null}::uuid IS NULL
                    OR e.correlation_id = ${query.correlationId ?? null}::uuid)
               AND (${query.targetId ?? null}::uuid IS NULL
                    OR e.target_id = ${query.targetId ?? null}::uuid)
               AND (${query.subjectPersonId ?? null}::uuid IS NULL
                    OR e.subject_person_id = ${query.subjectPersonId ?? null}::uuid)
               AND (${query.actionPrefix ?? null}::text IS NULL
                    OR e.action = ${query.actionPrefix ?? null}::text
                    OR pg_catalog.starts_with(e.action, ${query.actionPrefix ?? null}::text || '.'))
          ), touched AS (
            SELECT m.tenant_id AS affected, m.subject_person_id, m.occurred_at FROM matched m
            UNION ALL
            SELECT m.target_tenant_id, m.subject_person_id, m.occurred_at FROM matched m
             WHERE m.target_tenant_id IS NOT NULL AND m.target_tenant_id <> m.tenant_id
          )
          SELECT t.affected::text AS tenant_id,
                 count(*)::text AS event_count,
                 count(DISTINCT t.subject_person_id)::text AS person_count,
                 (extract(epoch FROM min(t.occurred_at)) * 1000)::float8 AS first_ms,
                 (extract(epoch FROM max(t.occurred_at)) * 1000)::float8 AS last_ms
            FROM touched t
           WHERE t.affected = ANY (${tenantArray}::uuid[])
             AND (${afterTenantId ?? null}::uuid IS NULL OR t.affected > ${afterTenantId ?? null}::uuid)
           GROUP BY t.affected
           ORDER BY t.affected
           LIMIT ${query.limit + 1}`)
      ).rows,
    { statementTimeoutMs: AFFECTED_TENANTS_TIMEOUT_MS },
  );

  const page = rows.slice(0, query.limit);
  const items = page.map((row) => ({
    tenantId: row.tenant_id,
    eventCount: count(row.event_count),
    personCount: count(row.person_count),
    firstOccurredAt: new Date(row.first_ms).toISOString(),
    lastOccurredAt: new Date(row.last_ms).toISOString(),
  }));

  await auditQuery(databases.api, caller, scope.grantId, query, afterTenantId, items, now);
  return {
    items,
    lastTenantId: rows.length > query.limit ? (page.at(-1)?.tenant_id ?? null) : null,
  };
}

/**
 * Audits a refused run with outcome `denied`. A failure to write is logged
 * and swallowed: the caller is refused either way, and an audit outage must
 * not turn a refusal into an error that hides it (like the policy guard).
 */
async function auditRefusal(
  db: Database,
  caller: IncidentCaller,
  query: AffectedTenantsQuery,
  now: Date,
): Promise<void> {
  try {
    await auditQuery(db, caller, undefined, query, undefined, [], now, 'denied');
  } catch (error) {
    logger.error({ err: error }, 'Could not audit a refused incident query');
  }
}

/** Writes `security.incident.affected_tenants_queried` on the HQ stream (self policy). */
async function auditQuery(
  db: Database,
  caller: IncidentCaller,
  grantId: string | undefined,
  query: AffectedTenantsQuery,
  afterTenantId: string | undefined,
  items: readonly AffectedTenant[],
  now: Date,
  outcome: 'success' | 'denied' = 'success',
): Promise<void> {
  const selectors: Record<string, string> = {};
  const add = (key: string, value: string | undefined): void => {
    if (value !== undefined) selectors[key] = value;
  };
  add('action_prefix', query.actionPrefix);
  add('actor_id', query.actorId);
  add('actor_session_id', query.actorSessionId);
  add('after_tenant_id', afterTenantId);
  add('correlation_id', query.correlationId);
  add('request_id', query.requestId);
  add('role_grant_id', query.roleGrantId);
  add('subject_person_id', query.subjectPersonId);
  add('target_id', query.targetId);
  const correlationId = getCorrelationId();
  await withTransactionContext(
    db,
    { tenantIds: [], personId: caller.personId, scopeAll: false },
    (tx) =>
      writeAuditEvent(tx, {
        tenantId: HQ_TENANT_ID,
        occurredAt: now,
        category: 'data_access',
        action: 'security.incident.affected_tenants_queried',
        outcome,
        // The incident reference ties every run to its incident record.
        reasonCode: query.incidentRef,
        // A read across every tenant's audit stream (TEN-05).
        severity: 'medium',
        actor: {
          type: 'person',
          id: caller.personId,
          ...(grantId === undefined ? {} : { roleGrantId: grantId }),
          ...(caller.sessionId === '' ? {} : { sessionId: caller.sessionId }),
        },
        actingScopeTenantId: HQ_TENANT_ID,
        route: '/v1/security/incidents/affected-tenants',
        ...(correlationId === undefined ? {} : { correlationId }),
        details: {
          kind: 'plain',
          schemaVersion: 1,
          values: {
            ...selectors,
            event_count: items.reduce((sum, item) => sum + item.eventCount, 0),
            tenant_count: items.length,
            window_from: new Date(query.from).toISOString(),
            window_to: new Date(query.to).toISOString(),
          },
        },
      }),
  );
}
