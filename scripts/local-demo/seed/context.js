// The shared state of one seed run: local settings, the API client, the
// Keycloak admin session and the ids found or created so far.
import { adminSession } from '../keycloak-admin.js';
import { localEnv } from '../env.js';
import { DemoApi } from './api.js';
import { ensureFactor, waitFor } from './keycloak-users.js';

/**
 * @typedef {object} SeedContext
 * @property {Record<string, string>} env The local /.env settings.
 * @property {DemoApi} api The API client.
 * @property {import('../keycloak-admin.js').AdminSession} admin The Keycloak admin session.
 * @property {Record<string, string>} ids Person ids by person key, and other ids by name.
 * @property {(message: string) => void} log Progress output.
 */

/**
 * Builds the context from the local settings.
 * @returns {Promise<SeedContext>} The context.
 */
export async function createContext() {
  const env = localEnv();
  const api = new DemoApi({
    apiUrl: `http://127.0.0.1:${env.PORT || '3000'}`,
    issuer: env.AUTH_ISSUER,
    webBaseUrl: env.IVU_WEB_BASE_URL,
  });
  return {
    env,
    api,
    admin: await adminSession(env),
    ids: {},
    log: (message) => console.log(`seed: ${message}`),
  };
}

/**
 * Waits until the person's GET /v1/me shows the permission on the tenant:
 * grants reach OpenFGA through the worker's tuple sync, a few seconds later.
 * @param {SeedContext} ctx The context.
 * @param {import('./people.js').DemoPerson} person The person.
 * @param {string} tenantId The tenant.
 * @param {string} code The permission code.
 * @returns {Promise<void>}
 */
export async function waitForPermission(ctx, person, tenantId, code) {
  await waitFor(`${code} for ${person.email}`, async () => {
    const me = await ctx.api.get(person, '/v1/me');
    return me.access.some(
      (/** @type {any} */ entry) => entry.tenantId === tenantId && entry.permissions.includes(code),
    );
  });
}

/**
 * Makes a staff person ready to sign in with their second factor (after the
 * worker's enrolment job) and drops held tokens, which the job revoked.
 * @param {SeedContext} ctx The context.
 * @param {import('./people.js').DemoPerson} person The person.
 * @returns {Promise<void>}
 */
export async function readyToSignIn(ctx, person) {
  await ensureFactor(ctx.admin, person);
  ctx.api.forgetTokens();
}

/**
 * Waits until the person can read the tenant: a new tenant reaches OpenFGA
 * (its place under its parent) through the worker's tuple sync.
 * @param {SeedContext} ctx The context.
 * @param {import('./people.js').DemoPerson} person The person.
 * @param {string} tenantId The tenant.
 * @returns {Promise<void>}
 */
export async function waitForTenant(ctx, person, tenantId) {
  await waitFor(`tenant ${tenantId} for ${person.email}`, async () => {
    const answer = await ctx.api.call(person, 'GET', `/v1/tenants/${tenantId}`, {
      expect: [200, 403, 404],
    });
    return answer.status === 200;
  });
}
