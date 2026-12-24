import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

// Testcontainers harness for database integration tests (Milestone 0 task 7).
// The image is built from docker/postgres/Dockerfile, the same pinned
// PostgreSQL 18 image (by digest) with the same extension packages as the
// local stack, and the same init scripts create the databases and the
// app_migrator login. Tests therefore run against what developers run.
// Every password is random per run and exists only inside the container.

const POSTGRES_CONTEXT = fileURLToPath(
  new URL('../../../../../../docker/postgres', import.meta.url),
);
const IMAGE_NAME = 'ivu-test/postgres:18.7';

export const APP_DATABASE = 'ivu';

export interface StartedPostgres {
  readonly container: StartedTestContainer;
  readonly host: string;
  readonly port: number;
  readonly migratorPassword: string;
}

function testPassword(): string {
  return `test-only-${randomBytes(16).toString('hex')}`;
}

export async function startPostgres(): Promise<StartedPostgres> {
  const image = await GenericContainer.fromDockerfile(POSTGRES_CONTEXT).build(IMAGE_NAME, {
    deleteOnExit: false,
  });
  const migratorPassword = testPassword();
  const container = await image
    .withUser('postgres')
    .withEnvironment({
      POSTGRES_USER: 'postgres',
      POSTGRES_PASSWORD: testPassword(),
      POSTGRES_DB: 'postgres',
      POSTGRES_INITDB_ARGS: '--auth-local=peer --auth-host=scram-sha-256',
      IVU_APP_DB: APP_DATABASE,
      APP_MIGRATOR_PASSWORD: migratorPassword,
      KEYCLOAK_DB_PASSWORD: testPassword(),
      OPENFGA_DB_PASSWORD: testPassword(),
    })
    .withCopyDirectoriesToContainer([
      {
        source: `${POSTGRES_CONTEXT}/init`,
        target: '/docker-entrypoint-initdb.d',
      },
    ])
    .withExposedPorts(5432)
    // The entrypoint starts a temporary server for the init scripts, stops
    // it, then starts the real one: wait for the second "ready" line.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(180_000)
    .start();
  return {
    container,
    host: container.getHost(),
    port: container.getMappedPort(5432),
    migratorPassword,
  };
}

/**
 * Where superuser commands run: a Testcontainers container, or the shared
 * local server reached through `docker exec` (shared-postgres.ts).
 */
export interface SuperuserShell {
  exec(
    command: string[],
    options: { readonly user: string },
  ): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

/**
 * Runs SQL as the superuser through the Unix socket inside the container (the
 * superuser cannot log in over TCP, docker/postgres/init/03-hba.sh). Test
 * setup only: creating scratch databases and reading the schema dump.
 */
export async function execAsSuperuser(
  container: SuperuserShell,
  command: readonly string[],
): Promise<string> {
  const result = await container.exec([...command], { user: 'postgres' });
  if (result.exitCode !== 0) {
    throw new Error(`${command[0]} failed (exit ${result.exitCode}): ${result.stderr}`);
  }
  return result.stdout;
}

export async function psqlAsSuperuser(
  container: SuperuserShell,
  database: string,
  sql: string,
): Promise<string> {
  return execAsSuperuser(container, [
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '--no-psqlrc',
    '-X',
    '-q',
    '-A',
    '-t',
    '-U',
    'postgres',
    '-d',
    database,
    '-c',
    sql,
  ]);
}
