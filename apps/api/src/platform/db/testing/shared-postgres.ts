import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { execAsSuperuser, psqlAsSuperuser, type SuperuserShell } from './postgres-container.js';
import { SHARED_POSTGRES_CONTAINER } from './shared-state.js';
import { FIXTURE_DATABASES, PRE_REFDATA_DATABASES, type ScratchDatabase } from './test-database.js';

// Database names and superuser steps on the shared local PostgreSQL (owner
// decision 2026-12-24). Every run gets its own databases, copied from
// templates built once per migration set: `ivu_run_<pid>_<rand>` stands in
// for `ivu`, and `ivu_run_<pid>_<rand>__<scratch name>` for each scratch
// database, made the first time a test connects to it. All names are made
// here from [a-z0-9_] only, and checked again before they reach SQL.

/** The templates of one migration set (see shared-templates.ts). */
export interface TemplateNames {
  /** Migrated, with the committed reference data and the fixture roles. */
  readonly main: string;
  /** Migrated, before the reference data (PRE_REFDATA_DATABASES). */
  readonly pre: string;
  /** `main` without the module schemas (FIXTURE_DATABASES). */
  readonly fixture: string;
}

/** What each test worker needs to route its connections (shared-worker-setup.ts). */
export interface SharedRunInfo {
  readonly runDatabase: string;
  readonly postgresContainer: string;
  readonly templates: TemplateNames;
}

declare module 'vitest' {
  export interface ProvidedContext {
    sharedRun?: SharedRunInfo;
  }
}

/** The comment that marks a finished template; a build that died has none. */
export const TEMPLATE_READY_COMMENT = 'ivu test template: ready';

const SAFE_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Returns the name unchanged, or throws when it could break out of SQL. */
export function checkedName(name: string): string {
  if (!SAFE_NAME.test(name)) throw new Error(`unsafe test database name: ${name}`);
  return name;
}

/** Runs superuser commands in the shared PostgreSQL container through `docker exec`. */
export function dockerSuperuserShell(
  container: string = SHARED_POSTGRES_CONTAINER,
): SuperuserShell {
  return {
    exec: (command, options) =>
      new Promise((resolve) => {
        execFile(
          'docker',
          ['exec', '-u', options.user, container, ...command],
          { maxBuffer: 256 * 1024 * 1024 },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
            resolve({ exitCode: code, stdout, stderr: stderr || (error?.message ?? '') });
          },
        );
      }),
  };
}

/** Runs each statement on its own (`-c` per statement), for CREATE and DROP DATABASE. */
export async function psqlEach(
  shell: SuperuserShell,
  database: string,
  statements: readonly string[],
): Promise<string> {
  const command = ['psql', '-v', 'ON_ERROR_STOP=1', '--no-psqlrc', '-X', '-q', '-A', '-t'];
  for (const statement of statements) command.push('-c', statement);
  return execAsSuperuser(shell, [...command, '-U', 'postgres', '-d', database]);
}

/** The template names of a migration-set hash. */
export function templateNames(hash: string): TemplateNames {
  const main = checkedName(`ivu_template_${hash}`);
  return { main, pre: checkedName(`${main}_pre`), fixture: checkedName(`${main}_fixture`) };
}

/** A new, unique run database name. */
export function newRunDatabaseName(): string {
  return checkedName(`ivu_run_${process.pid}_${randomBytes(3).toString('hex')}`);
}

/** The physical name of a scratch database in this run. */
export function scratchPhysicalName(runDatabase: string, scratch: ScratchDatabase): string {
  return checkedName(`${runDatabase}__${scratch}`);
}

/**
 * SQL text with each `DATABASE <logical name>` (ivu or scratch_*) replaced
 * by the name `physical` returns; names it does not know stay as they are.
 */
export function rewriteDatabaseNames(
  sql: string,
  physical: (logical: string) => string | undefined,
): string {
  return sql.replace(/\bDATABASE\s+(ivu|scratch_[a-z0-9_]+)\b/gi, (match, name: string) => {
    const target = physical(name);
    return target === undefined ? match : match.replace(name, target);
  });
}

/** Any run database name (newRunDatabaseName), with an optional scratch suffix. */
const RUN_DATABASE_NAMES = /\b(ivu_run_[0-9]+_[0-9a-f]{6})(?:__(scratch_[a-z0-9_]+))?\b/g;

/**
 * Text with this run's database names turned back into the logical ones
 * (`<run>__scratch_x` into `scratch_x`, `<run>` into `ivu`).
 */
export function restoreDatabaseNames(text: string, runDatabase: string): string {
  if (!text.includes(runDatabase)) return text;
  return text.replace(RUN_DATABASE_NAMES, (match, run: string, scratch: string | undefined) =>
    run === runDatabase ? (scratch ?? 'ivu') : match,
  );
}

/** The template a scratch database is copied from, as on the container path. */
export function templateFor(scratch: ScratchDatabase, templates: TemplateNames): string {
  if (scratch === 'scratch_empty') return 'template0';
  if (PRE_REFDATA_DATABASES.includes(scratch)) return templates.pre;
  if (FIXTURE_DATABASES.includes(scratch)) return templates.fixture;
  return templates.main;
}

/** True when a database of this name exists. */
export async function databaseExists(shell: SuperuserShell, name: string): Promise<boolean> {
  const out = await psqlAsSuperuser(
    shell,
    'postgres',
    `SELECT 1 FROM pg_database WHERE datname = '${checkedName(name)}'`,
  );
  return out.trim() === '1';
}

/** Copies a database from a template, owned by app_migrator as on the container path. */
export async function copyDatabase(
  shell: SuperuserShell,
  name: string,
  template: string,
): Promise<void> {
  // FILE_COPY copies the files and writes little WAL: cheaper on the tmpfs.
  await psqlEach(shell, 'postgres', [
    `CREATE DATABASE ${checkedName(name)} TEMPLATE ${checkedName(template)} OWNER app_migrator STRATEGY FILE_COPY`,
  ]);
}

/**
 * Makes one scratch database of this run, if it is not there yet. Each
 * scratch database belongs to one test file, so two workers never race for
 * the same one; an "already exists" error is still accepted.
 */
export async function ensureScratchDatabase(
  shell: SuperuserShell,
  run: SharedRunInfo,
  scratch: ScratchDatabase,
): Promise<void> {
  const name = scratchPhysicalName(run.runDatabase, scratch);
  if (await databaseExists(shell, name)) return;
  try {
    await copyDatabase(shell, name, templateFor(scratch, run.templates));
  } catch (error) {
    if (!(error instanceof Error && /already exists/.test(error.message))) throw error;
    return;
  }
  if (scratch === 'scratch_checks') {
    // As on the container path (review SEC-N5): a stored app.* setting for a
    // fixture role, only in scratch_checks.
    await psqlEach(shell, 'postgres', [
      // eslint-disable-next-line no-restricted-syntax -- test-only superuser fixture that plants the stored setting the SEC-N5 check must catch
      `ALTER ROLE fixture_builtin_holder IN DATABASE ${name} SET app.scope_all = 'on'`,
    ]);
  }
}

/**
 * Makes the run's stand-in for `ivu` from the main template, with the
 * template's database privileges: CREATE DATABASE does not copy them, and
 * `ivu` has no PUBLIC access (docker/postgres/init) but CONNECT for each
 * login role (login-roles migration).
 */
export async function createRunDatabase(
  shell: SuperuserShell,
  runDatabase: string,
  template: string,
): Promise<void> {
  await copyDatabase(shell, runDatabase, template);
  const run = checkedName(runDatabase);
  await psqlEach(shell, 'postgres', [
    `REVOKE ALL ON DATABASE ${run} FROM PUBLIC`,
    `DO $acl$
     DECLARE entry record;
     BEGIN
       FOR entry IN
         SELECT a.privilege_type, a.grantee
           FROM pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
          WHERE d.datname = '${checkedName(template)}'
       LOOP
         EXECUTE pg_catalog.format('GRANT %s ON DATABASE %I TO %s', entry.privilege_type, '${run}',
           CASE WHEN entry.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(entry.grantee)) END);
       END LOOP;
     END
     $acl$`,
    `COMMENT ON DATABASE ${run} IS 'ivu test run, pid ${process.pid}, ${new Date().toISOString()}'`,
  ]);
}

/** Drops databases, ending their sessions; a template is unmarked first. */
export async function dropDatabases(
  shell: SuperuserShell,
  names: readonly string[],
): Promise<void> {
  for (const name of names.map(checkedName)) {
    await psqlEach(shell, 'postgres', [
      `ALTER DATABASE ${name} WITH IS_TEMPLATE false`,
      `DROP DATABASE ${name} WITH (FORCE)`,
    ]).catch(async (error: unknown) => {
      if (await databaseExists(shell, name)) throw error;
    });
  }
}

/** Lists databases whose names match a regular expression (made here, not from input). */
export async function listDatabases(shell: SuperuserShell, pattern: string): Promise<string[]> {
  const out = await psqlAsSuperuser(
    shell,
    'postgres',
    `SELECT datname FROM pg_database WHERE datname ~ '${pattern.replace(/'/g, "''")}' ORDER BY 1`,
  );
  return out.split('\n').filter((line) => line.length > 0);
}

/** Drops this run's databases: the stand-in for `ivu` and every scratch copy. */
export async function dropRunDatabases(shell: SuperuserShell, runDatabase: string): Promise<void> {
  const run = checkedName(runDatabase);
  await dropDatabases(shell, await listDatabases(shell, `^${run}($|__)`));
}

/**
 * Roles that test files create and drop again (`fixture_<what>_<pid>`,
 * `fn_fixture_<pid>`, `rds_iam`); one still present was left by a run that
 * crashed before its clean-up.
 */
const LEFTOVER_TEST_ROLES = '^((fixture_[a-z_]+|fn_fixture)_[0-9]+|rds_iam)$';

/**
 * Drops what earlier runs left behind: run databases (only one run holds
 * the run lock, so every run database found now belongs to a run that
 * ended or crashed), the templates of other migration sets, and the
 * temporary roles of test files, so they cannot change this run's checks.
 */
export async function sweepLeftovers(shell: SuperuserShell, current: TemplateNames): Promise<void> {
  const stale = (await listDatabases(shell, '^ivu_(run|template)_')).filter(
    (name) => ![current.main, current.pre, current.fixture].includes(name),
  );
  await dropDatabases(shell, stale);
  const roles = await psqlAsSuperuser(
    shell,
    'postgres',
    `SELECT rolname FROM pg_roles WHERE rolname ~ '${LEFTOVER_TEST_ROLES}' ORDER BY 1`,
  );
  const names = roles.split('\n').filter((line) => line.length > 0);
  if (names.length > 0) {
    await psqlEach(
      shell,
      'postgres',
      names.map((name) => `DROP ROLE IF EXISTS ${checkedName(name)}`),
    );
  }
}
