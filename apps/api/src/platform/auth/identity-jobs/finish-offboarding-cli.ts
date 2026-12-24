// Owner-only command (task 14 review S1, lead decision): repeats the
// Keycloak step (disable the user, end every session) of an offboarding
// request whose database step has run, after the worker's job used up its
// retries (alert `identity-offboarding-incomplete`). It acts only on what
// the request row says (the person's identities); it refuses a pending
// request, whose database step belongs to the worker job as its actor, acts
// only on accounts still locked and is refused after a rehire (R2-S1). It
// holds the person's IdentityJobLock (R2-N4) and writes one audit event
// `core.offboarding.finished`, success or failure (R2-S3).
// Runbook: docs/runbooks/identity-jobs.md.
//
//   pnpm --filter @ivu/api build
//   pnpm --filter @ivu/api identity:finish-offboarding <request id>
import {
  exitOnConfigError,
  parseWorkerConfig,
  removeMigratorSecret,
  removeWorkerForeignKeys,
  workerDatabaseTls,
  workerIdentityJobConfig,
  ConfigError,
} from '../../config/config.js';
import { createDatabaseClients } from '../../db/clients.js';
import { KeycloakIdentityAdmin } from '../keycloak-identity-admin.js';
import { IdentityJobLock, IdentityJobStore } from './identity-job-store.js';
import { OffboardingJob } from './offboarding-job.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The worker's database clients of the command: two connections (R2-N4). */
function workerDatabase(config: ReturnType<typeof parseWorkerConfig>) {
  return createDatabaseClients({
    role: 'app_worker',
    writer: {
      host: config.DATABASE_HOST,
      port: config.DATABASE_PORT,
      database: config.DATABASE_NAME,
      user: 'app_worker',
      password: config.DATABASE_WORKER_PASSWORD,
      ssl: workerDatabaseTls(config) ? { rejectUnauthorized: true } : false,
      // One connection for the person's lock, one for the work (R2-N4).
      max: 2,
      connectionTimeoutMillis: config.DATABASE_CONNECTION_TIMEOUT_MS,
    },
  });
}

async function main(): Promise<void> {
  const requestId = process.argv[2] ?? '';
  if (!UUID.test(requestId)) {
    process.stderr.write('usage: identity:finish-offboarding <request id (lower-case UUID)>\n');
    process.exit(64);
  }
  let config;
  let identity;
  try {
    removeMigratorSecret(process.env);
    removeWorkerForeignKeys(process.env);
    identity = workerIdentityJobConfig(process.env);
    if (identity === undefined) {
      throw new ConfigError(
        ['IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET'],
        '  - IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET: missing (the command calls Keycloak)',
      );
    }
    config = parseWorkerConfig(process.env);
  } catch (error) {
    return exitOnConfigError(error);
  }
  const database = workerDatabase(config);
  try {
    const store = new IdentityJobStore(database.writer);
    const job = new OffboardingJob(
      store,
      new KeycloakIdentityAdmin({
        jwksUri: identity.AUTH_JWKS_URI,
        clientId: identity.IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID,
        clientSecret: identity.IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET,
      }),
      config.AUTH_ISSUER,
    );
    const request = await store.offboardingRequest(requestId);
    if (request === undefined) throw new Error('no offboarding request with this id');
    // The person's identity jobs never overlap, the command included (R2-N4).
    const result = await new IdentityJobLock(database.writerPool).run(request.personId, () =>
      job.finishKeycloakStep(requestId),
    );
    // IDs and counts only (TOP-8).
    process.stdout.write(`offboarding ${requestId}: ${result.sessionsEnded} identities disabled\n`);
  } catch (error) {
    process.stderr.write(
      `offboarding ${requestId} not finished: ${error instanceof Error ? error.name : 'unknown error'}\n`,
    );
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

await main();
