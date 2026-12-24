import { randomBytes } from 'node:crypto';
import type { TestProject } from 'vitest/node';
import { loadMigrations } from '../migrations/migration-files.js';
import { MIGRATIONS_DIR } from '../migrations/paths.js';
import { runMigrations } from '../migrations/runner.js';
import { LOGIN_ROLES } from '../roles.js';
import { APP_DATABASE, psqlAsSuperuser, startPostgres } from './postgres-container.js';
import { MANAGED_SCHEMAS } from '../schemas.js';
import { startValkey } from '../../jobs/testing/valkey-container.js';
import { startSharedOpenFga } from '../../authz/testing/openfga-container.js';
import {
  FIXTURE_DATABASES,
  PRE_REFDATA_DATABASES,
  SCRATCH_DATABASES,
  type DatabaseTestInfo,
} from './test-database.js';
import { connectClient } from './connection-retry.js';
import { applyCommittedRefdata, takeSchemaSnapshot } from './schema-snapshot.js';
import { isSharedTestMode } from './shared-state.js';
import { setupShared } from './shared-global-setup.js';

export { normalizeSchemaDump } from './schema-snapshot.js';

// Vitest global setup for the integration tests (vitest.integration.config.ts).
// Starts one PostgreSQL container, applies every migration to the fresh `ivu`
// database as app_migrator (D20: "migrations run up on a fresh database"),
// gives the login roles throwaway passwords, takes the schema dump for the
// snapshot test, applies the committed reference data as app_refdata_sync
// (Milestone 1 task 1: deploys run refdata:apply after db:migrate), and
// creates scratch databases (copies of the migrated database, plus one
// empty) for tests that need their own fixtures. It also starts one Valkey
// container for the BullMQ tests, and OpenFGA under access control with a
// fake client-credentials issuer (Milestone 1 task 5) for the authorization
// tests; OpenFGA keeps its tables in this PostgreSQL's `openfga` database.
//
// With IVU_TEST_SHARED=1 (local runs only, owner decision 2026-12-24) it
// starts no container: shared-global-setup.ts uses the shared local server
// (docker/test-shared) instead. CI never sets it.

/** Vitest global setup: the shared local server, or fresh containers (the default). */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (isSharedTestMode()) return setupShared(project);
  const postgres = await startPostgres();
  // Valkey for the BullMQ tests (task 10), started once for the whole run.
  const valkey = await startValkey();
  const loginPassword = `test-only-${randomBytes(16).toString('hex')}`;

  const client = await connectClient({
    host: postgres.host,
    port: postgres.port,
    database: APP_DATABASE,
    user: 'app_migrator',
    password: postgres.migratorPassword,
  });
  try {
    const migrations = await loadMigrations(MIGRATIONS_DIR);
    await runMigrations({ client, migrations, phase: 'all' });
    // Test-only credentials. In AWS the deploy sets them (Secrets Manager or
    // IAM authentication); migrations never set passwords.
    for (const role of LOGIN_ROLES) {
      await client.query(`ALTER ROLE ${role} PASSWORD '${loginPassword}'`);
    }
  } finally {
    await client.end();
  }

  // Copies taken before the reference data, for the first-apply tests; the
  // source database must have no other connections.
  for (const name of PRE_REFDATA_DATABASES) {
    await psqlAsSuperuser(
      postgres.container,
      'postgres',
      `CREATE DATABASE ${name} TEMPLATE ${APP_DATABASE} OWNER app_migrator`,
    );
  }
  // The committed reference data, as a deploy applies it after migrations,
  // with the fake test rows of refdata/fixtures/ (test only, fix round 1 D2).
  await applyCommittedRefdata({
    host: postgres.host,
    port: postgres.port,
    database: APP_DATABASE,
    loginPassword,
  });

  // Superuser-only fixtures for the built-in role membership check: names
  // outside app_* / fn_*, so only the test that asks for them sees them.
  await psqlAsSuperuser(
    postgres.container,
    APP_DATABASE,
    `CREATE ROLE fixture_builtin_holder NOLOGIN;
     GRANT pg_monitor TO fixture_builtin_holder;
     CREATE ROLE fixture_builtin_login LOGIN;
     GRANT fixture_builtin_holder TO fixture_builtin_login;`,
  );

  const schemaSnapshot = await takeSchemaSnapshot(postgres.container, APP_DATABASE);

  // Copies need the source database without other connections: done here,
  // before any test file connects to it.
  for (const name of SCRATCH_DATABASES) {
    if (PRE_REFDATA_DATABASES.includes(name)) continue;
    const template = name === 'scratch_empty' ? 'template0' : APP_DATABASE;
    await psqlAsSuperuser(
      postgres.container,
      'postgres',
      `CREATE DATABASE ${name} TEMPLATE ${template} OWNER app_migrator`,
    );
  }
  // Superuser-only fixture for the context-setting check (review SEC-N5): a
  // stored app.* setting for a fixture role, only in scratch_checks.
  await psqlAsSuperuser(
    postgres.container,
    'postgres',
    // eslint-disable-next-line no-restricted-syntax -- test-only superuser fixture that plants the stored setting the SEC-N5 check must catch
    "ALTER ROLE fixture_builtin_holder IN DATABASE scratch_checks SET app.scope_all = 'on'",
  );
  // Fixture databases keep the roles and the `app` functions but lose every
  // other migrated schema, so their tests can create their own `core`,
  // `sis` or `audit` fixtures without clashing with real tables.
  const fixtureSchemas = MANAGED_SCHEMAS.filter((schema) => schema !== 'app');
  for (const name of FIXTURE_DATABASES) {
    await psqlAsSuperuser(
      postgres.container,
      name,
      fixtureSchemas.map((schema) => `DROP SCHEMA IF EXISTS ${schema} CASCADE;`).join('\n'),
    );
  }

  // OpenFGA last: its setup changes the `openfga` login's password, and a
  // catalog write before the schema dump could change the order pg_dump
  // lists policy roles in.
  const openfga = await startSharedOpenFga(postgres).catch(async (error: unknown) => {
    await Promise.allSettled([valkey.container.stop(), postgres.container.stop()]);
    throw error;
  });

  const info: DatabaseTestInfo = {
    host: postgres.host,
    port: postgres.port,
    migratorPassword: postgres.migratorPassword,
    loginPassword,
    schemaSnapshot,
    migrationCount: (await loadMigrations(MIGRATIONS_DIR)).length,
  };
  project.provide('database', info);
  project.provide('valkey', valkey.worker);
  project.provide('valkeyApi', valkey.api);
  project.provide('openfga', openfga.info);

  return async () => {
    await openfga.stop();
    await valkey.container.stop();
    await postgres.container.stop();
  };
}
