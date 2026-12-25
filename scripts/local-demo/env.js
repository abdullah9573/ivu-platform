// Reads the local settings files of the demo stack (/.env and friends) into
// plain objects. Local development only; the values are never printed.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Parses a dotenv file: KEY=VALUE lines, # comments; no quotes or expansion
 * (the example files use neither).
 * @param {string} name File name at the repository root, for example `.env`.
 * @returns {Record<string, string>} The settings; empty when the file is missing.
 */
export function readEnvFile(name) {
  const path = join(ROOT, name);
  if (!existsSync(path)) return {};
  /** @type {Record<string, string>} */
  const values = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  return values;
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

/** URL settings of /.env that must point at this machine. */
const LOCAL_URLS = [
  'AUTH_ISSUER',
  'AUTH_JWKS_URI',
  'NEXT_PUBLIC_API_BASE_URL',
  'NEXT_PUBLIC_KEYCLOAK_ISSUER',
  'IVU_WEB_BASE_URL',
  'OPENFGA_API_URL',
];

/**
 * Throws unless the value is a URL on this machine.
 * @param {string} key The setting's name.
 * @param {string | undefined} value The setting.
 * @returns {void}
 */
function requireLocalUrl(key, value) {
  let host = '';
  try {
    host = new URL(value ?? '').hostname;
  } catch {
    // An unparsable value is refused below.
  }
  if (!LOCAL_HOSTS.includes(host)) throw new Error(`local-demo: ${key} must point at localhost`);
}

/**
 * The root /.env, checked to be a development file whose database, sign-in
 * and API addresses are all on this machine, so the demo tools never run
 * against anything but the local stack.
 * @returns {Record<string, string>} The settings.
 */
export function localEnv() {
  const env = readEnvFile('.env');
  if (env.NODE_ENV !== 'development') {
    throw new Error('local-demo: /.env is missing or NODE_ENV is not development');
  }
  if (!LOCAL_HOSTS.includes(env.DATABASE_HOST ?? '')) {
    throw new Error('local-demo: DATABASE_HOST must be 127.0.0.1 or localhost');
  }
  for (const key of LOCAL_URLS) requireLocalUrl(key, env[key]);
  return env;
}

/**
 * Checks every local settings file the demo stack uses (/.env, and the
 * migration and reference-data logins) before anything runs.
 * @returns {void}
 */
export function assertLocalSettings() {
  localEnv();
  requireLocalUrl('MIGRATOR_DATABASE_URL', readEnvFile('.env.migrator').MIGRATOR_DATABASE_URL);
  requireLocalUrl(
    'REFDATA_SYNC_DATABASE_URL',
    readEnvFile('.env.refdata-sync').REFDATA_SYNC_DATABASE_URL,
  );
}
