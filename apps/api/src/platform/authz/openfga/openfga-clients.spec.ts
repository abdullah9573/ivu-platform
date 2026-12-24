import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ACCESS_CONTROL_MODEL } from '../model/access-control-model.js';
import {
  AuthorizationUnavailableError,
  MethodLimitsMissingError,
  OpenFgaChecker,
  OpenFgaTupleStore,
  type OpenFgaSettings,
} from './openfga-clients.js';
import { MissingStoreError, bootstrapAccessControl } from './openfga-bootstrap.js';

// The startup checks of the OpenFGA per-method limits and the bootstrap
// reconciliation (Milestone 1 task 5; threat model FGA-1), against a local
// fake of the OpenFGA HTTP API and the token endpoint. The real server is
// covered by method-limits.int.spec.ts; this fake covers the answers a
// misconfigured server gives, which the real test setup never has.

const STORE = '01JF0000000000000000000STA';
const MODEL = '01JF0000000000000000000MDA';
const AC_STORE = '01JF0000000000000000000ACS';
const AC_MODEL = '01JF0000000000000000000ACM';

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
}

type Handler = (call: Call) => { status: number; body: unknown };

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('OpenFGA clients against a fake server (FGA-1)', () => {
  let server: Server;
  let baseUrl: string;
  let handler: Handler;
  let calls: Call[];

  beforeAll(async () => {
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const raw = await readBody(request);
        const path = request.url ?? '';
        if (path === '/token') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ access_token: 'test-only-token', expires_in: 300 }));
          return;
        }
        const call = {
          method: request.method ?? '',
          path,
          body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
        };
        calls.push(call);
        const answer = handler(call);
        response.writeHead(answer.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(answer.body));
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    calls = [];
    // OpenFGA v1.23.1's access-control refusal: HTTP 401 with code forbidden.
    handler = () => ({
      status: 401,
      body: { code: 'forbidden', message: 'the principal is not authorized to perform the action' },
    });
  });

  function settings(): OpenFgaSettings {
    return {
      apiUrl: baseUrl,
      storeId: STORE,
      authorizationModelId: MODEL,
      credentials: {
        tokenUrl: `${baseUrl}/token`,
        audience: 'openfga',
        clientId: 'ivu-openfga-api',
        clientSecret: 'test-only-secret-0000000',
      },
      timeoutMs: 2_000,
    };
  }

  const forbidden = {
    status: 401,
    body: { code: 'forbidden', message: 'the principal is not authorized to perform the action' },
  };
  const invalid = { status: 400, body: { code: 'validation_error', message: 'invalid' } };

  it('accepts a server that refuses the API Write and model writes, without changing anything', async () => {
    await expect(new OpenFgaChecker(settings(), 10).verifyMethodLimits()).resolves.toBeUndefined();

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST /stores/${STORE}/write`,
      `POST /stores/${STORE}/authorization-models`,
    ]);
    // The Write probe deletes a tuple the sync never writes, and fails if it is missing.
    expect(calls[0]!.body).toMatchObject({
      deletes: {
        tuple_keys: [
          {
            user: 'person:00000000-0000-0000-0000-000000000000',
            relation: 'holder',
            object: 'grant:00000000-0000-0000-0000-000000000000',
          },
        ],
        on_missing: 'error',
      },
    });
  });

  it('also accepts the refusal sent as HTTP 403', async () => {
    handler = () => ({ status: 403, body: { code: 'forbidden', message: 'not authorized' } });

    await expect(new OpenFgaChecker(settings(), 10).verifyMethodLimits()).resolves.toBeUndefined();
  });

  it.each([
    ['allows the call', { status: 200, body: {} }],
    ['lets the call through and rejects only its content', invalid],
  ])('stops the API when the server %s (FGA-1)', async (_label, answer) => {
    handler = (call) => (call.path.endsWith('/write') ? answer : forbidden);

    await expect(new OpenFgaChecker(settings(), 10).verifyMethodLimits()).rejects.toBeInstanceOf(
      MethodLimitsMissingError,
    );
  });

  it('stops the API when the server accepts a model write', async () => {
    handler = (call) =>
      call.path.endsWith('/authorization-models')
        ? { status: 201, body: { authorization_model_id: MODEL } }
        : forbidden;

    await expect(new OpenFgaChecker(settings(), 10).verifyMethodLimits()).rejects.toBeInstanceOf(
      MethodLimitsMissingError,
    );
  });

  it('stops the worker when the server accepts its model write, and checks nothing else', async () => {
    handler = () => invalid;

    await expect(new OpenFgaTupleStore(settings()).verifyMethodLimits()).rejects.toBeInstanceOf(
      MethodLimitsMissingError,
    );
    expect(calls.map((call) => call.path)).toEqual([`/stores/${STORE}/authorization-models`]);
  });

  it('fails closed when the limits cannot be confirmed (sign-in refused or server error)', async () => {
    for (const answer of [
      { status: 401, body: { code: 'invalid_claims', message: 'invalid claims' } },
      { status: 403, body: { code: 'unauthenticated' } },
      { status: 500, body: { code: 'internal_error' } },
    ]) {
      handler = () => answer;
      await expect(new OpenFgaChecker(settings(), 10).verifyMethodLimits()).rejects.toBeInstanceOf(
        AuthorizationUnavailableError,
      );
    }
  });

  it.each([
    ['the IVU store', { accessControlStoreId: AC_STORE, storeId: undefined }],
    ['the access-control store', { accessControlStoreId: undefined, storeId: STORE }],
  ])('bootstrap: refuses a missing id of %s unless asked to create stores', async (_label, ids) => {
    await expect(
      bootstrapAccessControl({
        apiUrl: baseUrl,
        credentials: { ...settings().credentials, clientId: 'ivu-openfga-deploy' },
        timeoutMs: 2_000,
        accessControlModelId: AC_MODEL,
        ...ids,
        clients: { api: 'ivu-openfga-api', sync: 'ivu-openfga-sync', deploy: 'ivu-openfga-deploy' },
        createStores: false,
      }),
    ).rejects.toBeInstanceOf(MissingStoreError);
    // Nothing reached the server: no store was created and no grant moved.
    expect(calls).toEqual([]);
  });

  it('bootstrap: keeps exactly the reviewed grants, deleting every other tuple', async () => {
    const stale = {
      user: 'application:someone-else',
      relation: 'writer',
      object: `store:${STORE}`,
    };
    const kept = {
      user: 'application:ivu-openfga-api',
      relation: 'reader',
      object: `store:${STORE}`,
    };
    handler = (call) => {
      if (call.path === `/stores/${AC_STORE}/authorization-models/${AC_MODEL}`) {
        return {
          status: 200,
          body: { authorization_model: { id: AC_MODEL, ...ACCESS_CONTROL_MODEL } },
        };
      }
      if (call.path === `/stores/${AC_STORE}/read`) {
        return {
          status: 200,
          body: {
            tuples: [stale, kept].map((key) => ({ key, timestamp: '2026-12-21T00:00:00Z' })),
            continuation_token: '',
          },
        };
      }
      if (call.path === `/stores/${AC_STORE}/write`) return { status: 200, body: {} };
      return { status: 404, body: { code: 'undefined_endpoint' } };
    };

    const result = await bootstrapAccessControl({
      apiUrl: baseUrl,
      credentials: { ...settings().credentials, clientId: 'ivu-openfga-deploy' },
      timeoutMs: 2_000,
      accessControlStoreId: AC_STORE,
      accessControlModelId: AC_MODEL,
      storeId: STORE,
      clients: { api: 'ivu-openfga-api', sync: 'ivu-openfga-sync', deploy: 'ivu-openfga-deploy' },
      createStores: false,
    });

    expect(result).toMatchObject({ created: [], written: 3, deleted: 1 });
    const writes = calls.filter((call) => call.path === `/stores/${AC_STORE}/write`);
    expect(writes.map((call) => call.body)).toEqual([
      expect.objectContaining({
        deletes: expect.objectContaining({ tuple_keys: [stale] }),
        authorization_model_id: AC_MODEL,
      }),
      expect.objectContaining({
        writes: expect.objectContaining({
          tuple_keys: [
            { user: 'application:ivu-openfga-sync', relation: 'reader', object: `store:${STORE}` },
            { user: 'application:ivu-openfga-sync', relation: 'writer', object: `store:${STORE}` },
            {
              user: 'application:ivu-openfga-deploy',
              relation: 'model_writer',
              object: `store:${STORE}`,
            },
          ],
        }),
      }),
    ]);
  });
});
