import { randomBytes } from 'node:crypto';
import {
  ClientWriteRequestOnDuplicateWrites,
  CredentialsMethod,
  OpenFgaClient,
} from '@openfga/sdk';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { inject } from 'vitest';
import { psqlAsSuperuser, type StartedPostgres } from '../../db/testing/postgres-container.js';
import { accessControlGrants } from '../model/access-control-model.js';
import { type OpenFgaCredentials, type OpenFgaSettings } from '../openfga/openfga-clients.js';
import { bootstrapAccessControl, deployAuthorizationModel } from '../openfga/openfga-bootstrap.js';
import { FakeOidcIssuer } from './fake-oidc-issuer.js';

// The OpenFGA of the integration tests (Milestone 0 task 13, Milestone 1
// task 5; threat model FGA-1): the same image, pinned by digest, as
// docker/openfga (a test compares them), set up the way the local stack
// is, once per test run by the global setup:
//
// 1. a fake of Keycloak's client-credentials sign-in (FakeOidcIssuer) for
//    the three OpenFGA clients of the realm file (api, sync, deploy) and
//    one test-only admin client;
// 2. OpenFGA's tables in the global test PostgreSQL (database `openfga`);
// 3. the bootstrap server (access control off) and `bootstrapAccessControl`,
//    the code `authz:bootstrap` runs, then one test-only grant: the admin
//    client is admin of system:fga, so each test file can create its own
//    store (the real setup has no admin);
// 4. the OpenFGA server with access control on, which every test uses.
//
// OpenFGA reaches PostgreSQL by its IP on Docker's default bridge network
// and the fake issuer through host.docker.internal; the tests reach
// OpenFGA through its mapped port.

/** The pinned OpenFGA image; must equal the one in docker/openfga/compose.yaml. */
export const OPENFGA_IMAGE =
  'openfga/openfga:v1.23.1@sha256:f13741663ffebe9ad606fe9f6ed8b38120f55555cf91cdc6e7f322f642517f54';

/** ListObjects caps the test server runs with (FGA-6). */
export const TEST_LIST_OBJECTS_MAX_RESULTS = 50;

/** The test-only client that may create stores and grant access (never in the realm file). */
export const TEST_ADMIN_CLIENT_ID = 'ivu-openfga-test-admin';

/** The shared test OpenFGA, as the global setup provides it to every test file. */
export interface StartedOpenFga {
  /** The server with access control on. */
  readonly apiUrl: string;
  readonly accessControlStoreId: string;
  readonly accessControlModelId: string;
  /** The store the bootstrap created (unused by tests; they make their own). */
  readonly bootstrapStoreId: string;
  readonly clients: {
    readonly api: OpenFgaCredentials;
    readonly sync: OpenFgaCredentials;
    readonly deploy: OpenFgaCredentials;
    /** Test-only system admin. */
    readonly admin: OpenFgaCredentials;
  };
  /**
   * Start of every test store's name. Set on the shared local server only
   * (shared-openfga.ts), so a run can delete its own stores at the end.
   */
  readonly storeNamePrefix?: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    openfga: StartedOpenFga;
  }
}

function secret(): string {
  return `test-only-${randomBytes(16).toString('hex')}`;
}

/** An SDK client signed in with these client credentials. */
export function fgaClient(
  apiUrl: string,
  credentials: OpenFgaCredentials,
  storeId?: string,
): OpenFgaClient {
  return new OpenFgaClient({
    apiUrl,
    ...(storeId === undefined ? {} : { storeId }),
    credentials: {
      method: CredentialsMethod.ClientCredentials,
      config: {
        apiTokenIssuer: credentials.tokenUrl,
        apiAudience: credentials.audience,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
      },
    },
  });
}

function openFgaServer(environment: Record<string, string>): GenericContainer {
  return (
    new GenericContainer(OPENFGA_IMAGE)
      .withCommand(['run'])
      .withEnvironment({
        ...environment,
        OPENFGA_PLAYGROUND_ENABLED: 'false',
        OPENFGA_LIST_OBJECTS_MAX_RESULTS: String(TEST_LIST_OBJECTS_MAX_RESULTS),
        OPENFGA_LIST_OBJECTS_DEADLINE: '2s',
        OPENFGA_LOG_LEVEL: 'warn',
      })
      // Linux has no host.docker.internal by default; Docker Desktop has it.
      .withExtraHosts([{ host: 'host.docker.internal', ipAddress: 'host-gateway' }])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp('/healthz', 8080).forStatusCode(200))
      .withStartupTimeout(120_000)
  );
}

/**
 * Starts the fake issuer and OpenFGA with access control for the whole
 * test run (global setup). Returns what the test files need and a stop
 * function for the end of the run.
 */
export async function startSharedOpenFga(
  postgres: StartedPostgres,
): Promise<{ readonly info: StartedOpenFga; readonly stop: () => Promise<void> }> {
  const ids = {
    api: 'ivu-openfga-api',
    sync: 'ivu-openfga-sync',
    deploy: 'ivu-openfga-deploy',
    admin: TEST_ADMIN_CLIENT_ID,
  };
  const secrets = { api: secret(), sync: secret(), deploy: secret(), admin: secret() };
  const issuer = await FakeOidcIssuer.start(
    new Map((Object.keys(ids) as (keyof typeof ids)[]).map((role) => [ids[role], secrets[role]])),
  );
  const containers: StartedTestContainer[] = [];
  const stop = async () => {
    await Promise.allSettled(containers.map((container) => container.stop()));
    await issuer.stop();
  };
  try {
    const credentials = (role: keyof typeof ids): OpenFgaCredentials => ({
      tokenUrl: issuer.tokenUrl,
      audience: 'openfga',
      clientId: ids[role],
      clientSecret: secrets[role],
    });
    const clients = {
      api: credentials('api'),
      sync: credentials('sync'),
      deploy: credentials('deploy'),
      admin: credentials('admin'),
    };

    // OpenFGA's own tables in the global PostgreSQL, as in docker/postgres.
    const datastorePassword = secret();
    await psqlAsSuperuser(
      postgres.container,
      'postgres',
      `ALTER ROLE openfga PASSWORD '${datastorePassword}'`,
    );
    const datastore = {
      OPENFGA_DATASTORE_ENGINE: 'postgres',
      OPENFGA_DATASTORE_URI: `postgres://${postgres.container.getIpAddress('bridge')}:5432/openfga?sslmode=disable`,
      OPENFGA_DATASTORE_USERNAME: 'openfga',
      OPENFGA_DATASTORE_PASSWORD: datastorePassword,
    };
    containers.push(
      await new GenericContainer(OPENFGA_IMAGE)
        .withCommand(['migrate'])
        .withEnvironment(datastore)
        .withWaitStrategy(Wait.forOneShotStartup())
        .withStartupTimeout(120_000)
        .start(),
    );
    const oidc = {
      ...datastore,
      OPENFGA_AUTHN_METHOD: 'oidc',
      OPENFGA_AUTHN_OIDC_ISSUER: issuer.issuer,
      OPENFGA_AUTHN_OIDC_AUDIENCE: 'openfga',
    };

    const bootstrapServer = await openFgaServer(oidc).start();
    let bootstrap;
    try {
      const bootstrapUrl = `http://${bootstrapServer.getHost()}:${bootstrapServer.getMappedPort(8080)}`;
      bootstrap = await bootstrapAccessControl({
        apiUrl: bootstrapUrl,
        credentials: clients.deploy,
        timeoutMs: 10_000,
        accessControlStoreId: undefined,
        accessControlModelId: undefined,
        storeId: undefined,
        clients: {
          api: clients.api.clientId,
          sync: clients.sync.clientId,
          deploy: clients.deploy.clientId,
        },
        createStores: true,
      });
      // Test only: the admin that creates each test file's store.
      await fgaClient(bootstrapUrl, clients.deploy, bootstrap.accessControlStoreId).write(
        {
          writes: [
            {
              user: `application:${TEST_ADMIN_CLIENT_ID}`,
              relation: 'admin',
              object: 'system:fga',
            },
          ],
        },
        { authorizationModelId: bootstrap.accessControlModelId },
      );
    } finally {
      await bootstrapServer.stop();
    }

    const server = await openFgaServer({
      ...oidc,
      OPENFGA_EXPERIMENTALS: 'enable-access-control',
      OPENFGA_ACCESS_CONTROL_ENABLED: 'true',
      OPENFGA_ACCESS_CONTROL_STORE_ID: bootstrap.accessControlStoreId,
      OPENFGA_ACCESS_CONTROL_MODEL_ID: bootstrap.accessControlModelId,
    }).start();
    containers.push(server);
    return {
      info: {
        apiUrl: `http://${server.getHost()}:${server.getMappedPort(8080)}`,
        accessControlStoreId: bootstrap.accessControlStoreId,
        accessControlModelId: bootstrap.accessControlModelId,
        bootstrapStoreId: bootstrap.storeId,
        clients,
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The shared OpenFGA (access control on), provided by the global setup. */
export function startOpenFga(): Promise<StartedOpenFga> {
  return Promise.resolve(inject('openfga'));
}

/**
 * A new store with the reviewed model deployed the way CI deploys it (the
 * deploy client, `model_writer`), and the access-control grants the
 * bootstrap gives the real store. Returns the settings each process would
 * hold, with its own client.
 */
export async function createTestStore(fga: StartedOpenFga): Promise<{
  readonly api: OpenFgaSettings;
  readonly sync: OpenFgaSettings;
  readonly deploy: OpenFgaSettings;
}> {
  const admin = fgaClient(fga.apiUrl, fga.clients.admin);
  const store = await admin.createStore({
    name: `${fga.storeNamePrefix ?? 'test-'}${randomBytes(4).toString('hex')}`,
  });
  await fgaClient(fga.apiUrl, fga.clients.admin, fga.accessControlStoreId).write(
    {
      writes: accessControlGrants(store.id, {
        api: fga.clients.api.clientId,
        sync: fga.clients.sync.clientId,
        deploy: fga.clients.deploy.clientId,
      }).map((grant) => ({ ...grant })),
    },
    {
      authorizationModelId: fga.accessControlModelId,
      conflict: { onDuplicateWrites: ClientWriteRequestOnDuplicateWrites.Ignore },
    },
  );
  const deployed = await deployAuthorizationModel({
    apiUrl: fga.apiUrl,
    storeId: store.id,
    credentials: fga.clients.deploy,
    timeoutMs: 10_000,
  });
  const base = {
    apiUrl: fga.apiUrl,
    storeId: store.id,
    authorizationModelId: deployed.authorizationModelId,
    timeoutMs: 5_000,
  };
  return {
    api: { ...base, credentials: fga.clients.api },
    sync: { ...base, credentials: fga.clients.sync },
    deploy: { ...base, credentials: fga.clients.deploy },
  };
}

/**
 * A raw SDK client signed in as one of the test clients, with the store and
 * pinned model of the settings, for tests that probe the server directly.
 */
export function rawOpenFgaClient(settings: OpenFgaSettings): OpenFgaClient {
  return new OpenFgaClient({
    apiUrl: settings.apiUrl,
    storeId: settings.storeId,
    authorizationModelId: settings.authorizationModelId,
    credentials: {
      method: CredentialsMethod.ClientCredentials,
      config: {
        apiTokenIssuer: settings.credentials.tokenUrl,
        apiAudience: settings.credentials.audience,
        clientId: settings.credentials.clientId,
        clientSecret: settings.credentials.clientSecret,
      },
    },
  });
}
