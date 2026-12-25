// Opens a franchise's accounting periods for the demo seed. HQ's book setup
// has no route yet, so, as the CMS pilot journey test does
// (apps/api/src/testing/cms-pilot/pilot-finance.ts), it calls the finance
// module's own domain function from the built API (apps/api/dist), as the
// app_api login with the finance officer as the acting person: the same
// database function and checks an HQ setup screen will use.
//
// A recorded exception, for the local stack only, to "never use the app_api
// credentials by hand" (docs/runbooks/hq-bootstrap-grants.md): the audit
// event names the demo finance officer as the actor, although no request of
// theirs opened the periods (decision log 2026-12-25, flagged for the owner).
// Once HQ's book setup has a route, the seed calls that route instead.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../env.js';

/**
 * Imports a module of the built API.
 * @param {string} path Path under apps/api/dist.
 * @returns {Promise<any>} The module.
 */
function apiModule(path) {
  return import(pathToFileURL(join(ROOT, 'apps', 'api', 'dist', path)).href);
}

/**
 * Opens this year's and next year's periods of the tenant, unless open.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} tenantId The franchise.
 * @param {import('./people.js').DemoPerson} officer A finance officer of the tenant.
 * @returns {Promise<void>}
 */
export async function openBook(ctx, tenantId, officer) {
  const periods = await ctx.api.get(officer, `/v1/tenants/${tenantId}/ledger/periods?limit=100`);
  const year = new Date().getUTCFullYear();
  const missing = [year, year + 1].filter(
    (y) => !periods.items.some((/** @type {any} */ p) => p.periodStart === `${y}-01-01`),
  );
  if (missing.length === 0) return;
  const platform = await apiModule('platform/index.js');
  const finance = await apiModule('modules/finance/index.js');
  const clients = platform.createDatabaseClients({
    role: 'app_api',
    writer: {
      host: ctx.env.DATABASE_HOST,
      port: Number(ctx.env.DATABASE_PORT),
      database: ctx.env.DATABASE_NAME,
      user: 'app_api',
      password: ctx.env.DATABASE_API_PASSWORD,
      ssl: false,
      max: 1,
    },
  });
  try {
    const context = { tenantIds: [tenantId], personId: ctx.ids[officer.key], scopeAll: false };
    for (const y of missing) {
      // A fresh correlation id, as a request would carry, for the audit trail.
      await platform.runWithCorrelationId(undefined, () =>
        platform.withTransactionContext(clients.writer, context, (/** @type {any} */ tx) =>
          finance.openAccountingPeriod(tx, {
            tenantId,
            periodStart: `${y}-01-01`,
            periodEnd: `${y}-12-31`,
          }),
        ),
      );
    }
  } finally {
    await clients.close();
  }
  ctx.log(`opened accounting periods ${missing.join(', ')} for ${tenantId}`);
}
