import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import type { DatabaseClients } from '../clients.js';
import { authorizeGlobalScope, type GlobalScopeAuthorization } from '../context/global-scope.js';
import { withTransactionContext, type TransactionContext } from '../context/transaction-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';

// Fixtures for tests of the tenant tree (Milestone 0 task 8). Every tenant
// is created through core.create_tenant() on the app_api_hq pool, exactly as
// the API will do it (D13); nothing writes the tree tables directly.

/**
 * An all-tenant scope authorization from a fake HQ-root registrar grant.
 * It is valid for 30 seconds after `now`, and withTransactionContext()
 * checks that against its own clock, so the default is the current time;
 * use the result at once.
 */
export function hqGlobalScope(now: Date = new Date()): GlobalScopeAuthorization {
  const authorization = authorizeGlobalScope({
    routeRequiresGlobalScope: true,
    permission: 'sis.record.manage',
    now,
    grants: [
      {
        id: '01900000-0000-7000-8000-0000000000f1',
        tenantId: HQ_TENANT_ID,
        scopeObjectId: null,
        kind: 'standard',
        status: 'approved',
        revokedAt: null,
        validFrom: new Date('2026-01-01T00:00:00Z'),
        validTo: null,
        role: {
          code: 'registrar',
          inheritsDown: true,
          allowsGlobalScope: true,
          permissions: ['sis.record.manage'],
        },
      },
    ],
  });
  if (authorization === null) throw new Error('fixture grant must allow global scope');
  return authorization;
}

/** The context of an HQ-root caller on the app_api_hq pool. */
export function hqContext(): TransactionContext {
  return { tenantIds: [], personId: null, scopeAll: true, globalScope: hqGlobalScope() };
}

/** The context of a caller whose scope is exactly these tenants. */
export function scopeContext(tenantIds: readonly string[]): TransactionContext {
  return { tenantIds, personId: null, scopeAll: false };
}

export interface NewTenant {
  readonly type: string;
  readonly parentId: string;
  readonly name: string;
  readonly countryCode?: string | null;
  readonly timezone?: string;
}

/** Creates a tenant through core.create_tenant() as an HQ-root caller. */
export async function createTenant(hq: DatabaseClients, tenant: NewTenant): Promise<string> {
  return withTransactionContext(hq.writer, hqContext(), async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT core.create_tenant(${tenant.type}, ${tenant.parentId}::uuid, ${tenant.name},
                                    NULL, NULL, NULL, ${tenant.countryCode ?? null},
                                    ${tenant.timezone ?? 'UTC'}) AS id`,
    );
    return result.rows[0]!.id;
  });
}

/**
 * The tenant and everything below it, from core.tenant_closure: the scope
 * array the server builds for a membership in that tenant (D3).
 */
export async function subtreeOf(clients: DatabaseClients, tenantId: string): Promise<string[]> {
  const result = await clients.writer.execute<{ id: string }>(
    sql`SELECT descendant_id AS id FROM core.tenant_closure
         WHERE ancestor_id = ${tenantId}::uuid ORDER BY depth, descendant_id`,
  );
  return result.rows.map((row) => row.id);
}

/** The closure rows of the whole tree as `ancestor>descendant:depth` text. */
export async function closureRows(clients: DatabaseClients): Promise<string[]> {
  const result = await clients.writer.execute<{ row: string }>(
    sql`SELECT ancestor_id || '>' || descendant_id || ':' || depth AS row
          FROM core.tenant_closure ORDER BY 1`,
  );
  return result.rows.map((row) => row.row);
}

/** The tenant-owned table template (db/templates/tenant-owned-table.sql). */
export const TENANT_TABLE_TEMPLATE = fileURLToPath(
  new URL('../../../../db/templates/tenant-owned-table.sql', import.meta.url),
);

/** Renders the template for one schema with a parent and a child table. */
export async function renderTenantTableTemplate(
  schema: string,
  parent: string,
  child: string,
): Promise<string> {
  const template = await readFile(TENANT_TABLE_TEMPLATE, 'utf8');
  return template
    .replaceAll('__SCHEMA__', schema)
    .replaceAll('__PARENT__', parent)
    .replaceAll('__CHILD__', child);
}
