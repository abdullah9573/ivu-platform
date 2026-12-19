import { randomBytes } from 'node:crypto';
import { CredentialsMethod, OpenFgaClient } from '@openfga/sdk';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { deployAuthorizationModel, type OpenFgaSettings } from '../openfga/openfga-clients.js';

// A throwaway OpenFGA for integration tests (Milestone 0 task 13): the same
// image, pinned by digest, as docker/openfga/compose.yaml (a test compares
// them), with the in-memory datastore and three random preshared keys, one
// per role (API, sync worker, deploy), as in the local stack (FGA-1).

/** The pinned OpenFGA image; must equal the one in docker/openfga/compose.yaml. */
export const OPENFGA_IMAGE =
  'openfga/openfga:v1.23.1@sha256:f13741663ffebe9ad606fe9f6ed8b38120f55555cf91cdc6e7f322f642517f54';

/** ListObjects caps the test server runs with (FGA-6). */
export const TEST_LIST_OBJECTS_MAX_RESULTS = 50;

/** A running test OpenFGA. */
export interface StartedOpenFga {
  readonly container: StartedTestContainer;
  readonly apiUrl: string;
  readonly keys: { readonly api: string; readonly sync: string; readonly deploy: string };
}

/** Starts OpenFGA with preshared-key authentication on. */
export async function startOpenFga(): Promise<StartedOpenFga> {
  const keys = {
    api: `test-api-${randomBytes(16).toString('hex')}`,
    sync: `test-sync-${randomBytes(16).toString('hex')}`,
    deploy: `test-deploy-${randomBytes(16).toString('hex')}`,
  };
  const container = await new GenericContainer(OPENFGA_IMAGE)
    .withCommand(['run'])
    .withEnvironment({
      OPENFGA_AUTHN_METHOD: 'preshared',
      OPENFGA_AUTHN_PRESHARED_KEYS: `${keys.api},${keys.sync},${keys.deploy}`,
      OPENFGA_PLAYGROUND_ENABLED: 'false',
      OPENFGA_LIST_OBJECTS_MAX_RESULTS: String(TEST_LIST_OBJECTS_MAX_RESULTS),
      OPENFGA_LIST_OBJECTS_DEADLINE: '2s',
      OPENFGA_LOG_LEVEL: 'warn',
    })
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp('/healthz', 8080).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start();
  return {
    container,
    apiUrl: `http://${container.getHost()}:${container.getMappedPort(8080)}`,
    keys,
  };
}

/**
 * A new store with the reviewed model deployed the way CI deploys it.
 * Returns the settings each process would hold, with its own key.
 */
export async function createTestStore(
  fga: StartedOpenFga,
): Promise<{ readonly api: OpenFgaSettings; readonly sync: OpenFgaSettings }> {
  const admin = new OpenFgaClient({
    apiUrl: fga.apiUrl,
    credentials: { method: CredentialsMethod.ApiToken, config: { token: fga.keys.deploy } },
  });
  const store = await admin.createStore({ name: `test-${randomBytes(4).toString('hex')}` });
  const deployed = await deployAuthorizationModel({
    apiUrl: fga.apiUrl,
    storeId: store.id,
    apiKey: fga.keys.deploy,
    timeoutMs: 10_000,
  });
  const base = {
    apiUrl: fga.apiUrl,
    storeId: store.id,
    authorizationModelId: deployed.authorizationModelId,
    timeoutMs: 5_000,
  };
  return { api: { ...base, apiKey: fga.keys.api }, sync: { ...base, apiKey: fga.keys.sync } };
}
