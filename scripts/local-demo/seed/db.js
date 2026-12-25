// Database access of the demo seed, for the few steps that have no API
// route (docs/runbooks/local-demo.md, "What the seed writes directly"). It
// uses the API's own `pg` package and the local logins from the git-ignored
// settings files; never a cloud database (localEnv checks the host).
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT, readEnvFile } from '../env.js';

const require = createRequire(join(ROOT, 'apps', 'api', 'package.json'));
const pg = require('pg');

/**
 * A connection string for a local login role.
 * @param {Record<string, string>} env The local /.env settings.
 * @param {'app_migrator' | 'app_refdata_sync'} role The login.
 * @returns {string} The URL.
 */
function urlFor(env, role) {
  const url =
    role === 'app_migrator'
      ? readEnvFile('.env.migrator').MIGRATOR_DATABASE_URL
      : readEnvFile('.env.refdata-sync').REFDATA_SYNC_DATABASE_URL;
  if (!url) throw new Error(`local-demo: no local URL for ${role}; run pnpm demo:up first`);
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost'].includes(host) || env.NODE_ENV !== 'development') {
    throw new Error('local-demo: the seed writes only to the local database');
  }
  return url;
}

/**
 * Runs `work` in one READ COMMITTED transaction as the login role, then
 * commits (or rolls back on any error).
 * @template T
 * @param {Record<string, string>} env The local /.env settings.
 * @param {'app_migrator' | 'app_refdata_sync'} role The login.
 * @param {(client: import('pg').Client) => Promise<T>} work The statements.
 * @returns {Promise<T>} What `work` returned.
 */
export async function inTransaction(env, role, work) {
  const client = new pg.Client({ connectionString: urlFor(env, role) });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Sets the acting person for the audit events of the next statements (the
 * transaction-local setting the API's context helper writes).
 * @param {import('pg').Client} client The connection.
 * @param {string} personId The operator's person id.
 * @returns {Promise<void>}
 */
export async function actAs(client, personId) {
  await client.query("SELECT set_config('app.person_id', $1, true)", [personId]);
}
