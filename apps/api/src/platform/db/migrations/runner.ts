import type { Client } from 'pg';
import { MIGRATOR_ROLE } from '../roles.js';
import {
  isConcurrentIndexStatement,
  type MigrationFile,
  type MigrationPhase,
} from './migration-files.js';

// Applies SQL-first migrations (database design D20) as app_migrator:
// - one global order; each file once, recorded with its SHA-256 checksum, and
//   an applied file that changed or disappeared stops the run;
// - `pre` runs before the deploy, `post` after it, `all` for fresh databases
//   (tests, local); a post-deploy file never runs before an earlier
//   pre-deploy file;
// - every transactional file runs with a short lock_timeout and a
//   statement_timeout; when the lock is not granted in time (SQLSTATE 55P03)
//   the file is rolled back and retried with exponential backoff, so a
//   migration aborts the deploy rather than block users;
// - a no-transaction file (CREATE INDEX CONCURRENTLY) is never retried: a
//   failed concurrent build leaves an INVALID index that a retry could not
//   repair. A concurrent index statement runs without lock_timeout (it waits
//   for older transactions by design) but with statement_timeout; any other
//   statement keeps lock_timeout. It is recorded only when no invalid index
//   exists afterwards;
// - one runner at a time (session advisory lock, waited for with a bound).

export type RunPhase = MigrationPhase | 'all';

export interface MigrationLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface RunMigrationsOptions {
  /** A connected client logged in as app_migrator. */
  readonly client: Client;
  readonly migrations: readonly MigrationFile[];
  readonly phase: RunPhase;
  /** D20: 2–5 s. */
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  /** Attempts per file when the lock times out. */
  readonly maxAttempts?: number;
  readonly backoffBaseMs?: number;
  /** Tries to take the runner lock, one second apart, before giving up. */
  readonly runnerLockAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logger?: MigrationLogger;
}

export interface RunMigrationsResult {
  readonly applied: readonly string[];
}

export class MigrationRunError extends Error {
  override readonly name = 'MigrationRunError';

  constructor(
    message: string,
    readonly migration?: string,
    override readonly cause?: unknown,
  ) {
    super(message);
  }
}

const LOCK_NOT_AVAILABLE = '55P03';
/** Fixed key for the runner's session advisory lock. */
const RUNNER_LOCK_KEY = "hashtextextended('ivu.schema_migrations', 0)";

const HISTORY_DDL = `
CREATE SCHEMA IF NOT EXISTS schema_migrations;
COMMENT ON SCHEMA schema_migrations IS 'Migration history (D20). No grants to application roles.';
CREATE TABLE IF NOT EXISTS schema_migrations.applied (
  version    text        PRIMARY KEY,
  name       text        NOT NULL,
  folder     text        NOT NULL,
  phase      text        NOT NULL CHECK (phase IN ('pre', 'post')),
  checksum   text        NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text        NOT NULL DEFAULT current_user
);
`;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const silentLogger: MigrationLogger = { info: () => undefined, warn: () => undefined };

/** Picks the files to apply now, after checking the recorded history. */
export function planMigrations(
  migrations: readonly MigrationFile[],
  applied: ReadonlyMap<string, string>,
  phase: RunPhase,
): MigrationFile[] {
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  for (const [version, checksum] of applied) {
    const file = byVersion.get(version);
    if (file === undefined) {
      throw new MigrationRunError(`applied migration ${version} is missing from the repository`);
    }
    if (file.checksum !== checksum) {
      throw new MigrationRunError(
        `applied migration ${file.relativePath} was changed after it ran; write a new migration instead`,
        file.relativePath,
      );
    }
  }
  const pending = migrations.filter((migration) => !applied.has(migration.version));
  if (phase === 'all') return pending;
  if (phase === 'pre') return pending.filter((migration) => migration.phase === 'pre');
  const posts = pending.filter((migration) => migration.phase === 'post');
  for (const post of posts) {
    const blocker = pending.find(
      (migration) => migration.phase === 'pre' && migration.version < post.version,
    );
    if (blocker !== undefined) {
      throw new MigrationRunError(
        `${post.relativePath} cannot run before the earlier pre-deploy migration ${blocker.relativePath}`,
        post.relativePath,
      );
    }
  }
  return posts;
}

async function applyOnce(
  client: Client,
  migration: MigrationFile,
  options: Required<Pick<RunMigrationsOptions, 'lockTimeoutMs' | 'statementTimeoutMs'>>,
): Promise<void> {
  const record = {
    text: 'INSERT INTO schema_migrations.applied (version, name, folder, phase, checksum) VALUES ($1, $2, $3, $4, $5)',
    values: [
      migration.version,
      migration.name,
      migration.folder,
      migration.phase,
      migration.checksum,
    ],
  };
  // Integers only, so the SET statements can be built as text. Session-level
  // SET (not SET LOCAL, which only the tenant-context helper may use), set
  // again before every attempt so a file cannot carry its own value over.
  // Only a concurrent index statement runs without lock_timeout (it waits for
  // older transactions by design); anything else keeps it, even in a
  // no-transaction file that the safety check should have refused.
  const lockTimeout =
    !migration.transactional && isConcurrentIndexStatement(migration.sql)
      ? 0
      : Math.trunc(options.lockTimeoutMs);
  await client.query(`SET lock_timeout = ${lockTimeout}`);
  await client.query(`SET statement_timeout = ${Math.trunc(options.statementTimeoutMs)}`);
  if (migration.transactional) {
    await client.query('BEGIN');
    try {
      await client.query(migration.sql);
      await client.query(record);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    return;
  }
  // A no-transaction file holds exactly one statement (migration-safety).
  await client.query(migration.sql);
  const { rows: invalid } = await client.query<{ name: string }>(
    `SELECT i.indexrelid::regclass::text AS name
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT i.indisvalid AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      ORDER BY 1`,
  );
  if (invalid.length > 0) {
    throw new Error(
      `invalid index ${invalid.map((row) => row.name).join(', ')} after a no-transaction ` +
        'migration; drop it (DROP INDEX CONCURRENTLY) in a new migration and build it again',
    );
  }
  await client.query(record);
}

/** Waits for the runner's advisory lock, at most `attempts` times one second apart. */
async function acquireRunnerLock(
  client: RunMigrationsOptions['client'],
  attempts: number,
  sleep: (ms: number) => Promise<void>,
  logger: MigrationLogger,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const { rows: lock } = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(${RUNNER_LOCK_KEY}) AS locked`,
    );
    if (lock[0]?.locked === true) break;
    if (attempt >= attempts) {
      throw new MigrationRunError(
        `another migration run holds the lock; gave up after ${attempt} attempts`,
      );
    }
    logger.warn('another migration run holds the lock; waiting');
    await sleep(1_000);
  }
}

/** How a migration is applied and retried. */
interface ApplySettings {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly maxAttempts: number;
  readonly backoffBaseMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly logger: MigrationLogger;
}

/**
 * Applies one migration; a transactional one whose lock is not granted in
 * time is retried with exponential backoff, up to maxAttempts.
 */
async function applyWithRetry(
  client: RunMigrationsOptions['client'],
  migration: MigrationFile,
  settings: ApplySettings,
): Promise<void> {
  const { lockTimeoutMs, statementTimeoutMs, maxAttempts, backoffBaseMs, sleep, logger } = settings;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await applyOnce(client, migration, { lockTimeoutMs, statementTimeoutMs });
      logger.info(`applied ${migration.relativePath}`);
      break;
    } catch (error) {
      if (
        migration.transactional &&
        errorCode(error) === LOCK_NOT_AVAILABLE &&
        attempt < maxAttempts
      ) {
        const delay = backoffBaseMs * 2 ** (attempt - 1);
        logger.warn(
          `${migration.relativePath}: lock not granted within ${lockTimeoutMs} ms ` +
            `(attempt ${attempt} of ${maxAttempts}); retrying in ${delay} ms`,
        );
        await sleep(delay);
        continue;
      }
      throw new MigrationRunError(
        `${migration.relativePath} failed${attempt > 1 ? ` after ${attempt} attempts` : ''}: ${errorMessage(error)}`,
        migration.relativePath,
        error,
      );
    }
  }
}

export async function runMigrations(options: RunMigrationsOptions): Promise<RunMigrationsResult> {
  const {
    client,
    phase,
    lockTimeoutMs = 3_000,
    statementTimeoutMs = 600_000,
    maxAttempts = 5,
    backoffBaseMs = 1_000,
    runnerLockAttempts = 60,
    sleep = defaultSleep,
    logger = silentLogger,
  } = options;

  const { rows: who } = await client.query<{ current_user: string }>('SELECT current_user');
  if (who[0]?.current_user !== MIGRATOR_ROLE) {
    throw new MigrationRunError(`migrations run only as ${MIGRATOR_ROLE} (D17)`);
  }

  await acquireRunnerLock(client, runnerLockAttempts, sleep, logger);
  try {
    await client.query(HISTORY_DDL);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations.applied',
    );
    const plan = planMigrations(
      options.migrations,
      new Map(rows.map((row) => [row.version, row.checksum])),
      phase,
    );

    const applied: string[] = [];
    for (const migration of plan) {
      const settings = { lockTimeoutMs, statementTimeoutMs, maxAttempts, backoffBaseMs };
      await applyWithRetry(client, migration, { ...settings, sleep, logger });
      applied.push(migration.relativePath);
    }
    return { applied };
  } finally {
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
    await client.query(`SELECT pg_advisory_unlock(${RUNNER_LOCK_KEY})`).catch(() => undefined);
  }
}
