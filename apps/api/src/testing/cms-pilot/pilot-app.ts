import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../../app.module.js';
import { FileVerificationJob, LocalFakeMalwareScanner } from '../../modules/files/index.js';
import { TEST_ISSUER, TokenFactory } from '../../platform/auth/testing/token-factory.js';
import { createTestStore, startOpenFga } from '../../platform/authz/testing/openfga-container.js';
import {
  seedOperator,
  seedTestCountry,
  type SeededOperator,
} from '../../platform/db/testing/identity-fixtures.js';
import { APP_DATABASE } from '../../platform/db/testing/postgres-container.js';
import {
  createTestClients,
  databaseInfo,
  type TestDatabase,
} from '../../platform/db/testing/test-database.js';
import { valkeyApiInfo } from '../../platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import {
  AuthzTupleSync,
  OpenFgaTupleStore,
  configureApiApp,
  createFastifyAdapter,
  parseConfig,
  withTransactionContext,
  type DatabaseClients,
} from '../../platform/index.js';
import { PilotStorage } from './pilot-storage.js';

// The application of the CMS pilot journey (Milestone 1 task 68; SRS §20 CMS
// pilot path): the real AppModule, built as main.ts builds it, against real
// PostgreSQL, OpenFGA and Valkey, as the slice specs run it. Keycloak is
// replaced by a local key set, S3 by the in-memory bucket (pilot-storage.ts)
// and the payment provider by the fake one (PAYMENT_PROVIDER=fake). Each
// phase spec starts its own app in its own scratch database.

/** The fake provider's webhook secret (test only). */
export const WEBHOOK_SECRET = 'example-webhook-secret-for-tests-only-0000';
const WEB = 'http://localhost:3100';

/** One running pilot application and what the journey needs beside it. */
export interface PilotApp {
  readonly db: TestDatabase;
  readonly app: NestFastifyApplication;
  readonly api: DatabaseClients;
  readonly worker: DatabaseClients;
  readonly keyStore: LocalKeyStore;
  readonly tokens: TokenFactory;
  readonly seeded: SeededOperator;
  readonly storage: PilotStorage;
  /** The finance clock (invoice dates, webhook times, statement periods); real time by default. */
  readonly clock: { now: Date };
  /** Pushes every grant to OpenFGA, as the worker's sync would; call after granting roles. */
  syncGrants(): Promise<void>;
  /** Runs the worker's checks on a file, as the worker would. */
  verifyFile(tenantId: string, fileId: string): Promise<void>;
  close(): Promise<void>;
}

async function jwksServerFor(tokens: TokenFactory): Promise<Server> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(tokens.jwks));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function pilotConfig(
  db: TestDatabase,
  jwksPort: number,
  fga: Awaited<ReturnType<typeof createTestStore>>,
) {
  const info = databaseInfo();
  const valkey = valkeyApiInfo();
  return parseConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    AUTH_ISSUER: TEST_ISSUER,
    AUTH_JWKS_URI: `http://127.0.0.1:${jwksPort}/realms/ivu/protocol/openid-connect/certs`,
    DATABASE_HOST: info.host,
    DATABASE_PORT: String(info.port),
    DATABASE_NAME: db,
    DATABASE_SSL: 'off',
    DATABASE_API_PASSWORD: info.loginPassword,
    DATABASE_API_HQ_PASSWORD: info.loginPassword,
    OPENFGA_API_URL: fga.api.apiUrl,
    OPENFGA_STORE_ID: fga.api.storeId,
    OPENFGA_AUTHORIZATION_MODEL_ID: fga.api.authorizationModelId,
    OPENFGA_TOKEN_URL: fga.api.credentials.tokenUrl,
    OPENFGA_TOKEN_AUDIENCE: fga.api.credentials.audience,
    OPENFGA_API_CLIENT_ID: fga.api.credentials.clientId,
    OPENFGA_API_CLIENT_SECRET: fga.api.credentials.clientSecret,
    AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
    VALKEY_HOST: valkey.host,
    VALKEY_PORT: String(valkey.port),
    VALKEY_API_USERNAME: valkey.username,
    VALKEY_API_PASSWORD: valkey.password,
    CORS_ALLOWED_ORIGINS: WEB,
    SELF_REGISTRATION_ENABLED: 'true',
    PAYMENT_PROVIDER: 'fake',
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ACCOUNTING_EXPORT_PROVIDER: 'csv-fake',
  });
}

function fileChecker(worker: DatabaseClients, storage: PilotStorage) {
  const job = new FileVerificationJob({
    db: worker.writer,
    storage,
    scanner: new LocalFakeMalwareScanner({ nodeEnv: 'test', storage }),
  });
  return async (tenantId: string, fileId: string): Promise<void> => {
    const handler = job.handler();
    const row = await withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      (tx) => handler.load(tx, fileId),
    );
    if (row === null) throw new Error('file not visible to the worker');
    await handler.afterCommit!(row, { tenantId, sourceId: fileId, correlationId: randomUUID() });
  };
}

/** Starts the pilot application on a scratch database (never the shared `ivu` one). */
export async function startPilotApp(db: TestDatabase): Promise<PilotApp> {
  if (db === APP_DATABASE) throw new Error('the pilot journey runs only in a scratch database');
  const fga = await createTestStore(await startOpenFga());
  const tokens = await TokenFactory.create();
  const jwks = await jwksServerFor(tokens);
  await seedTestCountry(db);
  const api = createTestClients('app_api', db);
  const worker = createTestClients('app_worker', db);
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const seeded = await seedOperator(db, api, keyStore);
  const storage = new PilotStorage();
  const clock = { now: new Date() };
  const config = pilotConfig(db, (jwks.address() as AddressInfo).port, fga);
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.forRoot(config, { keyStore, fileStorage: storage, financeClock: () => clock.now }),
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
    logger: false,
  });
  configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const sync = new AuthzTupleSync({
    db: worker.writer,
    store: new OpenFgaTupleStore(fga.sync),
    alert: () => undefined,
  });
  return {
    ...{ db, app, api, worker, keyStore, tokens, seeded, storage, clock },
    syncGrants: async () => void (await sync.checkDrift()),
    verifyFile: fileChecker(worker, storage),
    close: async () => {
      await app.close();
      await Promise.all([api.close(), worker.close()]);
      await new Promise((resolve) => jwks.close(resolve));
    },
  };
}
