import { sql } from 'drizzle-orm';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import type { ContextTransaction } from '../../db/context/transaction-context.js';
import type { EventSubscription } from '../../jobs/domain-event-consumer.js';
import type { TenantJobHandler, TenantSourceRow } from '../../jobs/tenant-job-worker.js';
import type { AuthzTupleSync } from './authz-tuple-sync.js';

// The event-driven OpenFGA tuple sync (database design D16; data model 4.3
// layer 1 and decision log 2026-12-19, task 13: grant and membership
// changes reach OpenFGA through the outbox; threat model FGA-3, VK-2,
// OBX-6; Milestone 0 task 13). Membership, grant, role-catalog and
// tenant-tree events from core.outbox reach the worker through the task-10
// consumer as tenant jobs that carry IDs only. Each handler re-reads its
// source row in a transaction scoped to the job's tenant (a forged or stale
// job naming another tenant's row finds nothing and is refused), then the
// sync rebuilds the tuples of that person or tenant from core, in the same
// transaction. The role re-sync is the exception: it runs after the job's
// transaction, in chunked transactions of its own (reviews R2-N3, R3-S1).
// The payload is never trusted.

/** The tenant job queue of the sync. */
export const AUTHZ_SYNC_QUEUE = 'authz-sync';

/** Job names of the sync. */
export const AUTHZ_SYNC_JOBS = {
  membership: 'authz.sync-membership',
  grant: 'authz.sync-grant',
  tenant: 'authz.sync-tenant',
  role: 'authz.sync-role',
} as const;

/** Name of the consumer in the job ids (`authz-sync--<event id>`), so each event syncs once. */
const CONSUMER = 'authz-sync';

/** Which events start which job; the source id is always the event's aggregate. */
export const AUTHZ_SYNC_SUBSCRIPTIONS: readonly EventSubscription[] = [
  {
    consumer: CONSUMER,
    eventTypes: ['core.membership.created', 'core.membership.changed'],
    jobName: AUTHZ_SYNC_JOBS.membership,
    sourceId: (event) => event.aggregateId,
  },
  {
    consumer: CONSUMER,
    eventTypes: ['core.role_grant.approved', 'core.role_grant.revoked'],
    jobName: AUTHZ_SYNC_JOBS.grant,
    sourceId: (event) => event.aggregateId,
  },
  {
    consumer: CONSUMER,
    eventTypes: ['core.tenant.created', 'core.tenant.reparented'],
    jobName: AUTHZ_SYNC_JOBS.tenant,
    sourceId: (event) => event.aggregateId,
  },
  {
    consumer: CONSUMER,
    eventTypes: ['core.role.access_changed'],
    jobName: AUTHZ_SYNC_JOBS.role,
    sourceId: (event) => event.aggregateId,
  },
];

interface PersonRow extends TenantSourceRow {
  readonly personId: string;
}

interface TenantRow extends TenantSourceRow {
  readonly treeTenantId: string;
}

interface RoleRow extends TenantSourceRow {
  readonly roleId: string;
}

/** The membership and grant handlers: both re-sync the person. */
function personHandlers(sync: AuthzTupleSync): TenantJobHandler<PersonRow>[] {
  const membership: TenantJobHandler<PersonRow> = {
    jobName: AUTHZ_SYNC_JOBS.membership,
    async load(tx: ContextTransaction, sourceId: string) {
      const rows = await tx.execute<{ tenant_id: string; person_id: string }>(
        sql`SELECT m.tenant_id::text, m.person_id::text FROM core.memberships m
             WHERE m.id = ${sourceId}::uuid`,
      );
      const row = rows.rows[0];
      return row === undefined ? null : { tenantId: row.tenant_id, personId: row.person_id };
    },
    async handle(tx, row) {
      await sync.syncPerson(row.personId, tx);
    },
  };
  const grant: TenantJobHandler<PersonRow> = {
    jobName: AUTHZ_SYNC_JOBS.grant,
    async load(tx: ContextTransaction, sourceId: string) {
      const rows = await tx.execute<{ tenant_id: string; person_id: string }>(
        sql`SELECT g.tenant_id::text, m.person_id::text
              FROM core.role_grants g
              JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
             WHERE g.id = ${sourceId}::uuid`,
      );
      const row = rows.rows[0];
      return row === undefined ? null : { tenantId: row.tenant_id, personId: row.person_id };
    },
    async handle(tx, row) {
      await sync.syncPerson(row.personId, tx);
    },
  };
  return [membership, grant];
}

/** The tenant-tree and role handlers, which run on the HQ tenant. */
function hqHandlers(
  sync: AuthzTupleSync,
): [TenantJobHandler<TenantRow>, TenantJobHandler<RoleRow>] {
  // The tree is HQ-owned (its events and audit stream are on the HQ tenant)
  // and kind G: the "source row" is the tenant's current parent edge, read
  // through the sync's definer function; a tenant without one is refused.
  const tenant: TenantJobHandler<TenantRow> = {
    jobName: AUTHZ_SYNC_JOBS.tenant,
    async load(tx: ContextTransaction, sourceId: string) {
      const rows = await tx.execute<{ child_id: string }>(
        sql`SELECT e.child_id::text FROM core.authz_tenant_edges(${sourceId}::uuid) e`,
      );
      const row = rows.rows[0];
      return row === undefined ? null : { tenantId: HQ_TENANT_ID, treeTenantId: row.child_id };
    },
    async handle(tx, row) {
      await sync.syncTenant(row.treeTenantId, tx);
    },
  };
  // The role catalog is HQ-defined reference data (kind R, readable by
  // app_worker): the job runs on the HQ tenant and re-reads the role.
  const role: TenantJobHandler<RoleRow> = {
    jobName: AUTHZ_SYNC_JOBS.role,
    async load(tx: ContextTransaction, sourceId: string) {
      const rows = await tx.execute<{ id: string }>(
        sql`SELECT r.id::text FROM core.roles r WHERE r.id = ${sourceId}::uuid`,
      );
      const row = rows.rows[0];
      return row === undefined ? null : { tenantId: HQ_TENANT_ID, roleId: row.id };
    },
    // The job's transaction only verifies the role; the chunked re-sync
    // (review R2-N3) opens its own transactions, so it runs after that
    // transaction has ended and returned its connection (review R3-S1).
    async handle() {},
    async afterCommit(row) {
      await sync.syncRole(row.roleId);
    },
  };
  return [tenant, role];
}

/** The job handlers of the sync, for a TenantJobWorker on the app_worker database. */
export function authzSyncHandlers(
  sync: AuthzTupleSync,
): readonly TenantJobHandler<TenantSourceRow>[] {
  return [
    ...personHandlers(sync),
    ...hqHandlers(sync),
  ] as readonly TenantJobHandler<TenantSourceRow>[];
}
