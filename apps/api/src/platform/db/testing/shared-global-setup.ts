import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { TestProject } from 'vitest/node';
import {
  deleteTestStores,
  SHARED_STORE_PREFIX,
  sharedOpenFgaInfo,
} from '../../authz/testing/shared-openfga.js';
import { deleteValkeyKeys } from '../../jobs/testing/valkey-sweep.js';
import type { ValkeySettings } from '../../jobs/valkey-connection.js';
import { loadMigrations } from '../migrations/migration-files.js';
import { MIGRATIONS_DIR } from '../migrations/paths.js';
import { connectClient } from './connection-retry.js';
import {
  alignPolicyRoleOrder,
  readCommittedSnapshot,
  takeSchemaSnapshot,
} from './schema-snapshot.js';
import {
  createRunDatabase,
  dockerSuperuserShell,
  dropRunDatabases,
  newRunDatabaseName,
  sweepLeftovers,
  templateNames,
} from './shared-postgres.js';
import {
  readSharedStackState,
  SHARED_LOCK_DATABASE,
  SHARED_POSTGRES_CONTAINER,
  SHARED_SPEC_CONTAINER_LABEL,
  type SharedStackState,
} from './shared-state.js';
import { ensureTemplates, templateHash } from './shared-templates.js';
import type { DatabaseTestInfo } from './test-database.js';

// The global setup's shared path (IVU_TEST_SHARED=1; owner decision
// 2026-12-24): no container is started. The run takes the run lock (one
// shared-mode run at a time, like scripts/heavy-test.sh, because roles are
// cluster-wide and some tests change memberships for a moment), clears what
// earlier runs left (databases, test roles, spec containers, Valkey keys,
// OpenFGA stores), builds the templates when their inputs or the day
// changed, stops when the cluster roles drifted since the build,
// copies its own stand-in for `ivu`, and gives the test files the same
// values a fresh-container run gives them. Scratch databases are copied
// only when a test first connects to one (shared-worker-setup.ts). At the
// end it drops its databases, deletes its OpenFGA stores and Valkey keys,
// and releases the lock.

async function sharedSchemaSnapshot(
  shell: ReturnType<typeof dockerSuperuserShell>,
  database: string,
): Promise<string> {
  const received = await takeSchemaSnapshot(shell, database);
  return alignPolicyRoleOrder(received, await readCommittedSnapshot());
}

/**
 * Removes containers that specs started in an earlier shared-mode run that
 * crashed (labelled; Ryuk stays off, review S5). Under the run lock no
 * other shared-mode run owns one.
 */
async function removeLeftoverSpecContainers(): Promise<void> {
  const run = promisify(execFile);
  const { stdout } = await run('docker', [
    'ps',
    '-aq',
    '--filter',
    `label=${SHARED_SPEC_CONTAINER_LABEL}=true`,
  ]);
  const ids = stdout.split('\n').filter((id) => /^[0-9a-f]+$/.test(id));
  if (ids.length > 0) await run('docker', ['rm', '-f', ...ids]);
}

/** Advisory lock key of a shared-mode run (any fixed number; all runs must agree). */
const RUN_LOCK_KEY = '7300224001';
const RUN_LOCK_WAIT_MS = 30 * 60_000;

interface RunLock {
  readonly client: pg.Client;
  release(): Promise<void>;
}

async function acquireRunLock(state: SharedStackState): Promise<RunLock> {
  const client = await connectClient({
    host: '127.0.0.1',
    port: state.postgresPort,
    database: SHARED_LOCK_DATABASE,
    user: 'app_migrator',
    password: state.migratorPassword,
    application_name: `ivu-test-run-${process.pid}`,
  });
  const deadline = Date.now() + RUN_LOCK_WAIT_MS;
  let announced = false;
  for (;;) {
    const { rows } = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS ok',
      [RUN_LOCK_KEY],
    );
    if (rows[0]?.ok === true) break;
    if (Date.now() > deadline) {
      await client.end();
      throw new Error('shared test stack: another integration run held the run lock for 30 min');
    }
    if (!announced) {
      console.warn('shared test stack: waiting for another integration run to finish');
      announced = true;
    }
    await sleep(2_000);
  }
  return {
    client,
    release: async () => {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [RUN_LOCK_KEY]).catch(() => {});
      await client.end();
    },
  };
}

function valkeySettings(state: SharedStackState): { worker: ValkeySettings; api: ValkeySettings } {
  const base = { host: '127.0.0.1', port: state.valkeyPort, tls: false };
  return {
    worker: { ...base, username: 'worker', password: state.valkeyWorkerPassword },
    api: { ...base, username: 'api', password: state.valkeyApiPassword },
  };
}

async function clearValkey(valkey: { worker: ValkeySettings; api: ValkeySettings }) {
  // Each user owns one prefix (docker/valkey/start.sh, threat model VK-1).
  await deleteValkeyKeys(valkey.worker, 'bull:*');
  await deleteValkeyKeys(valkey.api, 'ivu:api:*');
}

/** Vitest global setup on the shared local services; returns the teardown. */
export async function setupShared(project: TestProject): Promise<() => Promise<void>> {
  const state = readSharedStackState();
  const shell = dockerSuperuserShell(SHARED_POSTGRES_CONTAINER);
  const lock = await acquireRunLock(state);
  const runDatabase = newRunDatabaseName();
  const valkey = valkeySettings(state);
  const openfga = sharedOpenFgaInfo(state, runDatabase.replace(/^ivu_run_/, ''));
  try {
    const hash = await templateHash();
    // Under the run lock, every leftover belongs to a run that has ended.
    await sweepLeftovers(shell, templateNames(hash));
    await removeLeftoverSpecContainers();
    await clearValkey(valkey);
    await deleteTestStores(openfga, SHARED_STORE_PREFIX);
    const templates = await ensureTemplates(shell, state, hash, lock.client);
    await createRunDatabase(shell, runDatabase, templates.main);
    const info: DatabaseTestInfo = {
      host: '127.0.0.1',
      port: state.postgresPort,
      migratorPassword: state.migratorPassword,
      loginPassword: state.loginPassword,
      schemaSnapshot: await sharedSchemaSnapshot(shell, runDatabase),
      migrationCount: (await loadMigrations(MIGRATIONS_DIR)).length,
    };
    project.provide('database', info);
    project.provide('sharedRun', {
      runDatabase,
      postgresContainer: SHARED_POSTGRES_CONTAINER,
      templates,
    });
    project.provide('valkey', valkey.worker);
    project.provide('valkeyApi', valkey.api);
    project.provide('openfga', openfga);
  } catch (error) {
    await dropRunDatabases(shell, runDatabase).catch(() => {});
    await lock.release();
    throw error;
  }
  return async () => {
    const results = await Promise.allSettled([
      deleteTestStores(openfga, openfga.storeNamePrefix!),
      dropRunDatabases(shell, runDatabase),
      clearValkey(valkey),
    ]);
    await lock.release();
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  };
}
