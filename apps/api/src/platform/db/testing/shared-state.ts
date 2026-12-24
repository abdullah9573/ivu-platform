import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The shared local test services (owner decision 2026-12-24): one
// PostgreSQL, one Valkey and one OpenFGA that every local integration run
// reuses, started once by `scripts/test-shared.sh up` (docker/test-shared).
// That script writes the ports and the throwaway test-only secrets of the
// running stack to a state file outside the repository; this module reads
// it. CI never sets IVU_TEST_SHARED and keeps fresh Testcontainers.

/** True when this run uses the shared local services instead of fresh containers. */
export function isSharedTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.IVU_TEST_SHARED === '1';
}

/** The state directory `scripts/test-shared.sh` writes (it must agree). */
export function sharedStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.IVU_TEST_SHARED_STATE_DIR ?? join(homedir(), '.cache', 'ivu-test-shared');
}

/** The container name of the shared PostgreSQL (docker/test-shared/compose.yaml). */
export const SHARED_POSTGRES_CONTAINER = 'ivu-test-shared-postgres';

/**
 * The database the shared server's init script creates. Runs connect to it
 * as app_migrator only to hold the run lock and, when they build templates,
 * to set the login passwords; it holds no data.
 */
export const SHARED_LOCK_DATABASE = 'ivu';

/**
 * Label of the containers specs start themselves in shared mode (the AWS
 * emulator, the mail sink). Ryuk stays off (review S5), so the next run
 * removes any that a crashed run left behind.
 */
export const SHARED_SPEC_CONTAINER_LABEL = 'ivu.test.shared-spec';

/** Labels for a container a spec starts: the shared-mode label, or none (CI). */
export function specContainerLabels(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return isSharedTestMode(env) ? { [SHARED_SPEC_CONTAINER_LABEL]: 'true' } : {};
}

/** What a run needs from the shared stack. */
export interface SharedStackState {
  readonly postgresPort: number;
  readonly valkeyPort: number;
  readonly openfgaPort: number;
  readonly oidcPort: number;
  readonly migratorPassword: string;
  readonly loginPassword: string;
  readonly valkeyApiPassword: string;
  readonly valkeyWorkerPassword: string;
  readonly openfgaClientSecrets: {
    readonly api: string;
    readonly sync: string;
    readonly deploy: string;
    readonly admin: string;
  };
  readonly accessControlStoreId: string;
  readonly accessControlModelId: string;
  readonly bootstrapStoreId: string;
}

/** Parses `KEY=value` lines (no quoting; the script writes plain tokens). */
export function parseStateFile(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!);
  }
  return values;
}

function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key);
  if (value === undefined || value === '') {
    throw new Error(
      `shared test stack: ${key} is missing from the state file; run scripts/test-shared.sh up`,
    );
  }
  return value;
}

/** Reads the state of the running shared stack, or explains how to start it. */
export function readSharedStackState(env: NodeJS.ProcessEnv = process.env): SharedStackState {
  const path = join(sharedStateDir(env), 'state.env');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(
      `shared test stack: no state file at ${path}; run scripts/test-shared.sh up first`,
    );
  }
  const values = parseStateFile(text);
  const get = (key: string) => required(values, key);
  return {
    postgresPort: Number(get('IVU_TEST_PG_PORT')),
    valkeyPort: Number(get('IVU_TEST_VALKEY_PORT')),
    openfgaPort: Number(get('IVU_TEST_OPENFGA_PORT')),
    oidcPort: Number(get('IVU_TEST_OIDC_PORT')),
    migratorPassword: get('APP_MIGRATOR_PASSWORD'),
    loginPassword: get('TEST_LOGIN_PASSWORD'),
    valkeyApiPassword: get('VALKEY_API_PASSWORD'),
    valkeyWorkerPassword: get('VALKEY_WORKER_PASSWORD'),
    openfgaClientSecrets: {
      api: get('OIDC_SECRET_API'),
      sync: get('OIDC_SECRET_SYNC'),
      deploy: get('OIDC_SECRET_DEPLOY'),
      admin: get('OIDC_SECRET_ADMIN'),
    },
    accessControlStoreId: get('OPENFGA_ACCESS_CONTROL_STORE_ID'),
    accessControlModelId: get('OPENFGA_ACCESS_CONTROL_MODEL_ID'),
    bootstrapStoreId: get('OPENFGA_STORE_ID'),
  };
}
