import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import type { TestProject } from 'vitest/node';

// The CMS's integration tests get a database of their own (Milestone 1 task
// 33). Locally (IVU_TEST_SHARED=1, owner decision 2026-12-24) a fresh
// database and login on the shared test server (docker/test-shared),
// created and dropped through `docker exec` as its superuser, so no new
// container starts. In CI a fresh PostgreSQL container from docker/postgres.
// The CMS runs its committed migrations into it before the tests.

declare module 'vitest' {
  export interface ProvidedContext {
    cmsDatabaseUrl: string;
  }
}

const run = promisify(execFile);
const SHARED_CONTAINER = 'ivu-test-shared-postgres';
const POSTGRES_CONTEXT = fileURLToPath(new URL('../../../../docker/postgres', import.meta.url));

function secret(): string {
  return `test-only-${randomBytes(16).toString('hex')}`;
}

function sharedPort(): number {
  const dir = process.env.IVU_TEST_SHARED_STATE_DIR ?? join(homedir(), '.cache', 'ivu-test-shared');
  const text = readFileSync(join(dir, 'state.env'), 'utf8');
  const match = /^IVU_TEST_PG_PORT=(\d+)$/m.exec(text);
  if (match === null) throw new Error('shared test stack: run scripts/test-shared.sh up first');
  return Number(match[1]);
}

async function superuser(statements: readonly string[]): Promise<void> {
  const args = ['exec', '-u', 'postgres', SHARED_CONTAINER, 'psql', '-v', 'ON_ERROR_STOP=1', '-X'];
  for (const statement of statements) args.push('-c', statement);
  await run('docker', [...args, '-U', 'postgres', '-d', 'postgres']);
}

let container: StartedTestContainer | undefined;
let dropShared: (() => Promise<void>) | undefined;

/** Creates the run's database and provides its URL to the tests. */
export async function setup(project: TestProject): Promise<void> {
  if (process.env.IVU_TEST_SHARED === '1') {
    const name = `cms_test_${randomBytes(6).toString('hex')}`;
    const password = secret();
    await superuser([
      `CREATE ROLE ${name} LOGIN PASSWORD '${password}'`,
      `CREATE DATABASE ${name} OWNER ${name}`,
    ]);
    dropShared = () =>
      superuser([`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, `DROP ROLE IF EXISTS ${name}`]);
    project.provide(
      'cmsDatabaseUrl',
      `postgres://${name}:${password}@127.0.0.1:${sharedPort()}/${name}`,
    );
    return;
  }
  const password = secret();
  const image = await GenericContainer.fromDockerfile(POSTGRES_CONTEXT).build(
    'ivu-test/postgres:18.7',
    { deleteOnExit: false },
  );
  container = await image
    .withUser('postgres')
    .withEnvironment({ POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: password, POSTGRES_DB: 'cms' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  project.provide(
    'cmsDatabaseUrl',
    `postgres://postgres:${password}@${container.getHost()}:${container.getMappedPort(5432)}/cms`,
  );
}

/** Drops the run's database, or stops the container. */
export async function teardown(): Promise<void> {
  await dropShared?.();
  await container?.stop();
}
