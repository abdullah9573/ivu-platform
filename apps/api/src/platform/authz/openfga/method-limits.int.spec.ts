import { FgaApiError, type OpenFgaClient } from '@openfga/sdk';
import { AUTHORIZATION_MODEL } from '../model/authorization-model.js';
import {
  TEST_LIST_OBJECTS_MAX_RESULTS,
  createTestStore,
  rawOpenFgaClient,
  startOpenFga,
  type StartedOpenFga,
} from '../testing/openfga-container.js';
import { tuplesForEdges } from '../tuples/tuples.js';
import { OpenFgaChecker, OpenFgaTupleStore, isAccessControlRefusal } from './openfga-clients.js';
import { type OpenFgaSettings } from './openfga-types.js';

// OpenFGA per-method limits against a real server (Milestone 1 task 5;
// threat model FGA-1): OpenFGA's access control with Keycloak
// client-credentials tokens from the realm file's three clients. The
// server itself refuses the API's client Write and model writes, and the
// sync worker's client model writes; the deployment and the sync still
// work.

const id = (n: number): string => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const PARENT = id(0x501);
const CHILD = id(0x502);

/** `allowed`, `refused` (OpenFGA's access-control refusal) or the HTTP status of another failure. */
async function status(call: () => Promise<unknown>): Promise<number | 'allowed' | 'refused'> {
  try {
    await call();
    return 'allowed';
  } catch (error) {
    if (isAccessControlRefusal(error)) return 'refused';
    if (error instanceof FgaApiError && error.statusCode !== undefined) return error.statusCode;
    throw error;
  }
}

describe('OpenFGA per-method limits (FGA-1)', () => {
  let fga: StartedOpenFga;
  let settings: { api: OpenFgaSettings; sync: OpenFgaSettings; deploy: OpenFgaSettings };
  let ungrantedStore: OpenFgaSettings;
  let api: OpenFgaClient;
  let sync: OpenFgaClient;
  let deploy: OpenFgaClient;

  beforeAll(async () => {
    fga = await startOpenFga();
    settings = await createTestStore(fga);
    api = rawOpenFgaClient(settings.api);
    sync = rawOpenFgaClient(settings.sync);
    deploy = rawOpenFgaClient(settings.deploy);
    // A store with the reviewed model but no access-control grants at all.
    const admin = rawOpenFgaClient({ ...settings.deploy, credentials: fga.clients.admin });
    const bare = await admin.createStore({ name: 'test-ungranted' });
    const model = await rawOpenFgaClient({
      ...settings.deploy,
      storeId: bare.id,
      credentials: fga.clients.admin,
    }).writeAuthorizationModel(AUTHORIZATION_MODEL);
    ungrantedStore = {
      ...settings.api,
      storeId: bare.id,
      authorizationModelId: model.authorization_model_id,
    };
    await new OpenFgaTupleStore(settings.sync).apply({ writes: [edge()], deletes: [] });
  }, 120_000);

  function edge() {
    return tuplesForEdges([{ parentId: PARENT, childId: CHILD }])[0]!;
  }

  it('lets the sync worker read and write tuples, and the drift check read them back', async () => {
    const store = new OpenFgaTupleStore(settings.sync);
    await store.apply({ writes: [edge()], deletes: [] });

    expect(await store.read({ object: edge().object })).toEqual([edge()]);
  });

  it('refuses the API Write and model writes on the server', async () => {
    expect(await status(() => api.write({ writes: [edge()] }))).toBe('refused');
    expect(await status(() => api.write({ deletes: [edge()] }))).toBe('refused');
    expect(await status(() => api.writeAuthorizationModel(AUTHORIZATION_MODEL))).toBe('refused');
  });

  it('refuses the sync worker model writes on the server', async () => {
    expect(await status(() => sync.writeAuthorizationModel(AUTHORIZATION_MODEL))).toBe('refused');
  });

  it('refuses the deployment tuple writes and queries: it only writes and reads models', async () => {
    expect(await status(() => deploy.write({ writes: [edge()] }))).toBe('refused');
    expect(
      await status(() =>
        deploy.check({ user: edge().user, relation: edge().relation, object: edge().object }),
      ),
    ).toBe('refused');
    expect(await status(() => deploy.readAuthorizationModel())).toBe('allowed');
  });

  it('refuses every client store creation and deletion (nobody is admin)', async () => {
    for (const client of [api, sync, deploy]) {
      expect(await status(() => client.createStore({ name: 'test-refused' }))).toBe('refused');
      expect(await status(() => client.deleteStore())).toBe('refused');
    }
  });

  it('lets the API check only in a store it was granted (no cross-store access)', async () => {
    const tuple = edge();
    const question = { user: tuple.user, relation: tuple.relation, object: tuple.object };

    expect((await api.check(question)).allowed).toBe(true);
    for (const credentials of [settings.api.credentials, settings.sync.credentials]) {
      const elsewhere = rawOpenFgaClient({ ...ungrantedStore, credentials });
      expect(await status(() => elsewhere.check(question))).toBe('refused');
      expect(await status(() => elsewhere.write({ writes: [tuple] }))).toBe('refused');
    }
  });

  it('passes the startup checks of the API and the worker', async () => {
    const checker = new OpenFgaChecker(settings.api, TEST_LIST_OBJECTS_MAX_RESULTS);
    await expect(checker.verifyPinnedModel()).resolves.toBeUndefined();
    await expect(checker.verifyMethodLimits()).resolves.toBeUndefined();
    await expect(
      new OpenFgaTupleStore(settings.sync).verifyMethodLimits(),
    ).resolves.toBeUndefined();
  });

  it('refuses a token for another audience or a wrong secret', async () => {
    const wrongSecret = rawOpenFgaClient({
      ...settings.api,
      credentials: { ...settings.api.credentials, clientSecret: 'test-only-wrong-secret-000' },
    });
    const wrongAudience = rawOpenFgaClient({
      ...settings.api,
      credentials: { ...settings.api.credentials, audience: 'ivu-api' },
    });
    const tuple = edge();
    const question = { user: tuple.user, relation: tuple.relation, object: tuple.object };

    await expect(wrongSecret.check(question)).rejects.toThrow();
    expect(await status(() => wrongAudience.check(question))).toBe(401);
  });
});
