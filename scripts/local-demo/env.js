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

/**
 * The root /.env, checked to be a development file, so the demo tools never
 * run against anything but the local stack.
 * @returns {Record<string, string>} The settings.
 */
export function localEnv() {
  const env = readEnvFile('.env');
  if (env.NODE_ENV !== 'development') {
    throw new Error('local-demo: /.env is missing or NODE_ENV is not development');
  }
  for (const key of ['AUTH_ISSUER', 'NEXT_PUBLIC_API_BASE_URL']) {
    const url = new URL(env[key] ?? 'invalid:');
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
      throw new Error(`local-demo: ${key} must point at localhost`);
    }
  }
  return env;
}
