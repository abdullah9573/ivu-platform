// Opens North's fake payment provider account for the demo seed, so the
// student's checkout opens (Milestone 1 task 31; the provider is the fake
// until the owner chooses one, Q-7). Opening a provider account has no route
// yet, so, as the CMS pilot journey test does
// (apps/api/src/testing/cms-pilot/pilot-finance.ts), it calls the finance
// module's own domain function from the built API (apps/api/dist), as the
// app_api login with the demo HQ finance officer as the acting person: the
// database function requires a caller whose scope holds HQ (only HQ
// configures payment collection) and records them in the audit trail.
//
// The same recorded local-stack exception as finance-book.js (decision log
// 2026-12-25): once HQ's payment setup has a route, the seed calls it.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../env.js';
import { HQ_TENANT_ID } from './bootstrap.js';
import { PEOPLE } from './people.js';

/** The fake provider's reference of North's account, as its webhooks name it. */
export const DEMO_ACCOUNT_REF = 'acct_demo_north';

/**
 * Imports a module of the built API.
 * @param {string} path Path under apps/api/dist.
 * @returns {Promise<any>} The module.
 */
function apiModule(path) {
  return import(pathToFileURL(join(ROOT, 'apps', 'api', 'dist', path)).href);
}

/**
 * Opens the tenant's fake provider account once; a second run finds it.
 * @param {import('./context.js').SeedContext} ctx The context.
 * @param {string} tenantId The book (North).
 * @param {string} currency The book's currency.
 * @returns {Promise<void>}
 */
export async function providerAccount(ctx, tenantId, currency) {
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
  const context = {
    tenantIds: [HQ_TENANT_ID, tenantId],
    personId: ctx.ids[PEOPLE.hqFinance.key],
    scopeAll: false,
  };
  try {
    await platform.runWithCorrelationId(undefined, () =>
      platform.withTransactionContext(clients.writer, context, (/** @type {any} */ tx) =>
        finance.openProviderAccount(tx, {
          tenantId,
          provider: 'fake',
          accountRef: DEMO_ACCOUNT_REF,
          currency,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/demo',
        }),
      ),
    );
    ctx.log(`opened the fake payment provider account of ${tenantId}`);
  } catch (/** @type {any} */ error) {
    if (error?.code !== 'finance.provider_account_exists') throw error;
  } finally {
    await clients.close();
  }
}
