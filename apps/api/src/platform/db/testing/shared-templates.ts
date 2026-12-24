import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { REFDATA_DIR } from '../../refdata/refdata-files.js';
import { loadMigrations } from '../migrations/migration-files.js';
import { MIGRATIONS_DIR } from '../migrations/paths.js';
import { runMigrations } from '../migrations/runner.js';
import { LOGIN_ROLES } from '../roles.js';
import { MANAGED_SCHEMAS } from '../schemas.js';
import { connectClient } from './connection-retry.js';
import { execAsSuperuser, psqlAsSuperuser, type SuperuserShell } from './postgres-container.js';
import {
  applyCommittedRefdata,
  readCommittedSnapshot,
  rolesSection,
  rolesSummary,
  snapshotRolesSection,
} from './schema-snapshot.js';
import {
  checkedName,
  copyDatabase,
  dropDatabases,
  psqlEach,
  TEMPLATE_READY_COMMENT,
  templateNames,
  type TemplateNames,
} from './shared-postgres.js';
import type { SharedStackState } from './shared-state.js';

// The templates of the shared local PostgreSQL (owner decision 2026-12-24).
// They are built once per migration set, named by a hash of everything that
// shapes them, so a changed migration, reference data file or setup step
// gets fresh templates while unchanged runs only copy them. The global
// setup builds them while it holds the run lock, so two runs never race.

/** Bump when the template build below changes in a way the hashed files do not show. */
const TEMPLATE_FORMAT = '1';

const API_DIR = fileURLToPath(new URL('../../../../', import.meta.url));

/** The inputs of the templates: migrations, reference data and the code that applies them. */
const HASHED_PATHS = [
  MIGRATIONS_DIR,
  REFDATA_DIR,
  join(API_DIR, 'src/platform/db/migrations'),
  join(API_DIR, 'src/platform/db/roles.ts'),
  join(API_DIR, 'src/platform/db/schemas.ts'),
  join(API_DIR, 'src/platform/refdata'),
  join(API_DIR, 'src/platform/db/testing/schema-snapshot.ts'),
  join(API_DIR, 'src/platform/db/testing/shared-postgres.ts'),
  join(API_DIR, 'src/platform/db/testing/shared-templates.ts'),
  join(API_DIR, '../../docker/postgres'),
];

async function filesUnder(path: string): Promise<string[]> {
  if ((await stat(path)).isFile()) return [path];
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !/\.spec\.ts$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

/**
 * A short hash of the template inputs; part of the template names. The UTC
 * day is an input too: pg_partman makes partitions relative to the day the
 * migrations run (outbox 14 days ahead), so templates are rebuilt daily,
 * as a fresh container would make them from today.
 */
export async function templateHash(now: Date = new Date()): Promise<string> {
  const hash = createHash('sha256').update(`format ${TEMPLATE_FORMAT}\n`);
  hash.update(`day ${now.toISOString().slice(0, 10)}\n`);
  for (const path of HASHED_PATHS) {
    for (const file of await filesUnder(path)) {
      hash.update(`${relative(API_DIR, file)}\n`);
      hash.update(await readFile(file));
    }
  }
  return hash.digest('hex').slice(0, 12);
}

/**
 * Sets the run's throwaway password on every login role that exists yet.
 * Through app_migrator, which created the roles (CREATEROLE manages only
 * those), never on a command line.
 */
export async function setLoginPasswords(client: pg.Client, password: string): Promise<void> {
  for (const role of LOGIN_ROLES) {
    const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if (rowCount === 0) continue;
    await client.query(`ALTER ROLE ${role} PASSWORD '${password.replace(/'/g, "''")}'`);
  }
}

/** A short hash of the cluster's app_* and fn_* roles, with their settings and memberships. */
async function rolesFingerprint(shell: SuperuserShell): Promise<string> {
  const summary = await rolesSummary(shell, 'postgres');
  return createHash('sha256').update(summary).digest('hex').slice(0, 16);
}

/** The roles fingerprint a finished build recorded, or undefined when there is none. */
async function recordedRoles(shell: SuperuserShell, main: string): Promise<string | undefined> {
  const out = await psqlAsSuperuser(
    shell,
    'postgres',
    `SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = '${checkedName(main)}'`,
  );
  const prefix = `${TEMPLATE_READY_COMMENT}; roles `;
  const comment = out.trim();
  if (!comment.startsWith(prefix)) return undefined;
  const fingerprint = comment.slice(prefix.length);
  return /^[0-9a-f]{16}$/.test(fingerprint) ? fingerprint : undefined;
}

async function migrate(
  state: SharedStackState,
  database: string,
  lockClient: pg.Client,
): Promise<void> {
  const client = await connectClient({
    host: '127.0.0.1',
    port: state.postgresPort,
    database,
    user: 'app_migrator',
    password: state.migratorPassword,
  });
  try {
    await runMigrations({ client, migrations: await loadMigrations(MIGRATIONS_DIR), phase: 'all' });
  } finally {
    await client.end();
  }
  // Roles are cluster-wide: the migrations created them on the first build
  // and accepted them unchanged on later ones; only the password is set.
  await setLoginPasswords(lockClient, state.loginPassword);
}

/**
 * The fixture roles of the built-in membership check, as on the container
 * path, made only when missing: roles outlive every database.
 */
const FIXTURE_ROLES_SQL = `DO $fixture$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fixture_builtin_holder') THEN
    CREATE ROLE fixture_builtin_holder NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fixture_builtin_login') THEN
    CREATE ROLE fixture_builtin_login LOGIN;
  END IF;
  GRANT pg_monitor TO fixture_builtin_holder;
  GRANT fixture_builtin_holder TO fixture_builtin_login;
END
$fixture$`;

/**
 * A build records the cluster roles as its baseline, so it must start from
 * the committed ones: roles outlive databases, and roles left by another
 * branch's migrations or a run that died mid-test would otherwise become
 * the baseline unseen. A branch that changes roles and has not updated
 * db/schema.snapshot.sql yet sets IVU_TEST_SHARED_ACCEPT_ROLES=1. Returns false
 * when the roles differ and that opt-out accepted them.
 */
async function rolesMatchCommitted(shell: SuperuserShell): Promise<boolean> {
  const committed = snapshotRolesSection(await readCommittedSnapshot());
  const live = rolesSection(await rolesSummary(shell, 'postgres'));
  if (committed === '' || committed === live) return true;
  // Accepted for this run only: the templates stay unmarked, so the next
  // run without the opt-out rebuilds and checks them again.
  if (process.env.IVU_TEST_SHARED_ACCEPT_ROLES === '1') return false;
  throw new Error(
    'shared test stack: the cluster roles differ from db/schema.snapshot.sql; run ' +
      'scripts/test-shared.sh down, then up (or set IVU_TEST_SHARED_ACCEPT_ROLES=1 ' +
      'when this branch changes roles and its snapshot is not updated yet)',
  );
}

async function buildTemplates(
  shell: SuperuserShell,
  state: SharedStackState,
  names: TemplateNames,
  lockClient: pg.Client,
): Promise<void> {
  // As docker/postgres/init does for `ivu`: no PUBLIC access.
  await psqlEach(shell, 'postgres', [
    `CREATE DATABASE ${names.main} OWNER app_migrator`,
    `REVOKE ALL ON DATABASE ${names.main} FROM PUBLIC`,
    `GRANT CONNECT, TEMPORARY ON DATABASE ${names.main} TO app_migrator`,
  ]);
  // The extensions and pg_partman grants, by the same init script that
  // prepares `ivu` (mounted into the shared container).
  await execAsSuperuser(shell, [
    'env',
    `IVU_APP_DB=${names.main}`,
    'bash',
    '/docker-entrypoint-initdb.d/02-extensions.sh',
  ]);
  await migrate(state, names.main, lockClient);
  await copyDatabase(shell, names.pre, names.main);
  await applyCommittedRefdata({
    host: '127.0.0.1',
    port: state.postgresPort,
    database: names.main,
    loginPassword: state.loginPassword,
  });
  await psqlEach(shell, names.main, [FIXTURE_ROLES_SQL]);
  await copyDatabase(shell, names.fixture, names.main);
  const fixtureSchemas = MANAGED_SCHEMAS.filter((schema) => schema !== 'app');
  await psqlEach(shell, names.fixture, [
    fixtureSchemas.map((schema) => `DROP SCHEMA IF EXISTS ${schema} CASCADE;`).join('\n'),
  ]);
  await psqlEach(
    shell,
    'postgres',
    [names.pre, names.fixture, names.main].map(
      (name) => `ALTER DATABASE ${name} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
    ),
  );
  if (!(await rolesMatchCommitted(shell))) return;
  // Last: only a finished build is marked ready, with the roles it left.
  await psqlEach(shell, 'postgres', [
    `COMMENT ON DATABASE ${names.main} IS '${TEMPLATE_READY_COMMENT}; roles ${await rolesFingerprint(shell)}'`,
  ]);
}

/**
 * Returns the templates of the current migration set, building them first
 * when they are missing or a build died half-way. Call it only while
 * holding the run lock.
 */
export async function ensureTemplates(
  shell: SuperuserShell,
  state: SharedStackState,
  hash: string,
  lockClient: pg.Client,
): Promise<TemplateNames> {
  const names = templateNames(hash);
  const recorded = await recordedRoles(shell, names.main);
  if (recorded !== undefined) {
    // Roles outlive every database: a test that died half-way can leave a
    // changed membership or setting, which would change what the role and
    // RLS checks see. Stop instead of testing against it.
    if (recorded !== (await rolesFingerprint(shell))) {
      throw new Error(
        'shared test stack: the cluster roles changed since the templates were built ' +
          '(a run probably died mid-test); run scripts/test-shared.sh down, then up',
      );
    }
    // The passwords were set when the templates were built; setting them
    // again would only move the role rows in pg_authid (see schema-snapshot.ts).
    return names;
  }
  await dropDatabases(shell, [names.fixture, names.pre, names.main]);
  await buildTemplates(shell, state, names, lockClient);
  return names;
}
