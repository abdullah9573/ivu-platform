import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { CreateTenantRequest, Tenant } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type GlobalScopeAuthorization,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';

// The tenant API's work (Milestone 0 task 14; FMS-01; database design D3,
// D13; threat model API-1, API-2, TOP-1, TOP-3; data model 2.2).
//
// Creating a tenant goes only through core.create_tenant() (task 8), which
// checks the parent, the type rules and the caller's scope under the tree
// lock and, through its triggers, writes the audit event (task 9) and the
// outbox event (task 10) in the same transaction. The work runs inside
// executeIdempotent() (task 10), so a retried request with the same key
// replays the stored result and creates nothing. Regions and countries are
// created only with all-tenant scope on the app_api_hq pool: the policy
// guard grants it only to an HQ grant whose role holds core.tenant.create
// and audits its use (D3, task 13).
//
// Reading answers only tenants in the caller's own subtree (review SEC-N9):
// the id must be in the server-side scope, and the read runs under RLS with
// that scope. Anything else is 404, never 403 (data model 4.3).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface TenantRow extends Record<string, unknown> {
  id: string;
  type: Tenant['type'];
  name: string;
  legal_name: string | null;
  country_code: string | null;
  timezone: string;
  status: Tenant['status'];
  parent_id: string | null;
  created_at_ms: number;
}

function toTenant(row: TenantRow): Tenant {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    legalName: row.legal_name,
    countryCode: row.country_code,
    timezone: row.timezone,
    status: row.status,
    parentId: row.parent_id,
    createdAt: new Date(row.created_at_ms).toISOString(),
  };
}

// The tenant with its current parent. Times as epoch milliseconds, so the
// result does not depend on how the driver parses timestamptz.
const TENANT_COLUMNS = sql`t.id::text, t.type, t.name, t.legal_name, t.country_code, t.timezone,
  t.status, p.parent_id::text AS parent_id,
  (extract(epoch FROM t.created_at) * 1000)::float8 AS created_at_ms`;

async function readTenantRow(tx: ContextTransaction, id: string): Promise<Tenant | undefined> {
  const result = await tx.execute<TenantRow>(
    sql`SELECT ${TENANT_COLUMNS}
          FROM core.tenants t
          LEFT JOIN core.tenant_parents p ON p.tenant_id = t.id AND p.valid_to IS NULL
         WHERE t.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toTenant(row);
}

/** Who creates the tenant, all from the server side (the guard and the interceptor). */
export interface CreateTenantInput {
  /** The verified person (the sign-in guard). */
  readonly personId: string;
  /** The policy guard's all-tenant authorization for this request (D3). */
  readonly globalScope: GlobalScopeAuthorization;
  /** The idempotency key, route and request hash (the interceptor). */
  readonly idempotency: IdempotencyRequest;
  readonly body: CreateTenantRequest;
  /** The clock the policy guard used, so the authorization's age is judged the same way. */
  readonly now: () => Date;
}

/** A created or replayed tenant. */
export interface CreatedTenant {
  readonly outcome: IdempotentOutcome<string>;
  readonly tenant: Tenant;
}

/** PostgreSQL error classes core.create_tenant() raises for a request it refuses. */
const REFUSED = new Set(['42501', '22023', '23514', '23505']);

function databaseCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null) ?? undefined;
  const value = code?.code ?? code?.cause?.code;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Creates a region or a country (core.create_tenant), idempotently, on the
 * app_api_hq writer; returns the tenant (re-read, also on a replay).
 */
export async function createTenant(hq: Database, input: CreateTenantInput): Promise<CreatedTenant> {
  const context: TransactionContext = {
    tenantIds: [],
    personId: input.personId,
    scopeAll: true,
    globalScope: input.globalScope,
  };
  const options = { now: input.now };
  let outcome: IdempotentOutcome<string>;
  try {
    outcome = await executeIdempotent(
      hq,
      context,
      // A cross-tenant HQ action: the key belongs to the person on the HQ
      // tenant (data model 2.18; the HQ policies of core.idempotency_keys).
      { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.personId },
      async (tx) => {
        const { body } = input;
        const created = await tx.execute<{ id: string }>(
          sql`SELECT core.create_tenant(${body.type}, ${body.parentId}::uuid, ${body.name},
                                        NULL, NULL, ${body.legalName ?? null},
                                        ${body.countryCode ?? null}, ${body.timezone})::text AS id`,
        );
        const id = created.rows[0]!.id;
        return {
          result: { statusCode: 201, resourceType: 'core.tenant', resourceId: id },
          value: id,
        };
      },
      options,
    );
  } catch (error) {
    // The database refused the request (parent out of scope or missing, a
    // type rule, an unknown country or time zone): 422 with a fixed code;
    // the message, which may name values, never reaches the client.
    const code = databaseCode(error);
    if (code !== undefined && REFUSED.has(code)) {
      throw new UnprocessableEntityException({ code: 'tenant.create_refused' });
    }
    throw error;
  }
  const id = outcome.result.resourceId;
  if (id === null || !UUID.test(id)) throw new Error('tenant.create_result_invalid');
  // Read-your-write on the HQ writer, in the same all-tenant scope (D21).
  const tenant = await withTransactionContext(hq, context, (tx) => readTenantRow(tx, id), options);
  if (tenant === undefined) throw new Error('tenant.created_row_missing');
  return { outcome, tenant };
}

/** The caller's server-side scope (loadCallerAccess, via the policy guard). */
export interface TenantReader {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** One tenant in the caller's subtree, or 404 (data model 4.3; SEC-N9). */
export async function readTenant(db: Database, reader: TenantReader, id: string): Promise<Tenant> {
  if (!UUID.test(id) || !reader.tenantIds.includes(id)) throw new NotFoundException();
  const tenant = await withTransactionContext(
    db,
    { tenantIds: reader.tenantIds, personId: reader.personId, scopeAll: false },
    (tx) => readTenantRow(tx, id),
  );
  if (tenant === undefined) throw new NotFoundException();
  return tenant;
}

/**
 * The current children of a tenant in the caller's subtree, in id order
 * (keyset pagination, D19): at most `limit` rows after `afterId`, plus one
 * to tell whether a next page exists.
 */
export async function listChildTenants(
  db: Database,
  reader: TenantReader,
  query: { readonly parentId: string; readonly limit: number; readonly afterId?: string },
): Promise<Tenant[]> {
  if (!reader.tenantIds.includes(query.parentId)) throw new NotFoundException();
  return withTransactionContext(
    db,
    { tenantIds: reader.tenantIds, personId: reader.personId, scopeAll: false },
    async (tx) => {
      // RLS on core.tenants limits the rows to the caller's scope as well.
      const result = await tx.execute<TenantRow>(
        sql`SELECT ${TENANT_COLUMNS}
              FROM core.tenants t
              JOIN core.tenant_parents p ON p.tenant_id = t.id AND p.valid_to IS NULL
             WHERE p.parent_id = ${query.parentId}::uuid
               ${query.afterId === undefined ? sql`` : sql`AND t.id > ${query.afterId}::uuid`}
             ORDER BY t.id
             LIMIT ${query.limit + 1}`,
      );
      return result.rows.map(toTenant);
    },
  );
}
