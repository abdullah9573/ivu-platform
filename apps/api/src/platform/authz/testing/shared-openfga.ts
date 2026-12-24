import type { SharedStackState } from '../../db/testing/shared-state.js';
import { fgaClient, TEST_ADMIN_CLIENT_ID, type StartedOpenFga } from './openfga-container.js';

// The shared local OpenFGA (owner decision 2026-12-24; docker/test-shared):
// the same pinned image, access control on, set up once by
// `scripts/test-shared.sh up` the way the global setup sets up a fresh one
// (bootstrap, then the test-only admin grant). Its tokens come from the
// stack's fake client-credentials issuer (docker/test-shared/oidc-issuer.mjs),
// so no issuer runs in the test process. Each run names its stores with its
// own prefix and deletes them at the end; stores of a crashed run are
// deleted by the next run.

/** Start of the names of all test stores on the shared server. */
export const SHARED_STORE_PREFIX = 'test-';

/** The shared OpenFGA as the test files see it, for one run. */
export function sharedOpenFgaInfo(state: SharedStackState, runTag: string): StartedOpenFga {
  const tokenUrl = `http://127.0.0.1:${state.oidcPort}/token`;
  const credentials = (clientId: string, clientSecret: string) => ({
    tokenUrl,
    audience: 'openfga',
    clientId,
    clientSecret,
  });
  const secrets = state.openfgaClientSecrets;
  return {
    apiUrl: `http://127.0.0.1:${state.openfgaPort}`,
    accessControlStoreId: state.accessControlStoreId,
    accessControlModelId: state.accessControlModelId,
    bootstrapStoreId: state.bootstrapStoreId,
    clients: {
      api: credentials('ivu-openfga-api', secrets.api),
      sync: credentials('ivu-openfga-sync', secrets.sync),
      deploy: credentials('ivu-openfga-deploy', secrets.deploy),
      admin: credentials(TEST_ADMIN_CLIENT_ID, secrets.admin),
    },
    storeNamePrefix: `${SHARED_STORE_PREFIX}${runTag}-`,
  };
}

/** Deletes every store whose name starts with the prefix; returns how many. */
export async function deleteTestStores(fga: StartedOpenFga, prefix: string): Promise<number> {
  const admin = fgaClient(fga.apiUrl, fga.clients.admin);
  const doomed: string[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await admin.listStores({ pageSize: 100, continuationToken });
    for (const store of page.stores) {
      if (store.name.startsWith(prefix)) doomed.push(store.id);
    }
    continuationToken = page.continuation_token || undefined;
  } while (continuationToken !== undefined);
  for (const storeId of doomed) {
    await admin.deleteStore({ storeId });
  }
  return doomed.length;
}
