import 'reflect-metadata';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createGatewayApp } from './app.js';
import { CallScopeVerifier } from './auth/call-scope-verifier.js';
import { ServiceTokenVerifier } from './auth/service-token-verifier.js';
import { ModelGateway } from './model-calls/application/model-gateway.js';
import { TenantQuota } from './model-calls/domain/tenant-quota.js';
import { FakeModelProvider } from './providers/fake-model-provider.js';
import { MemoryIdempotencyStore } from './testing/memory-idempotency-store.js';
import { MemoryScopeReplayGuard } from './testing/memory-scope-replay-guard.js';
import { scopeTokenKit, type ScopeTokenKit } from './testing/scope-tokens.js';
import { MemoryQuotaCounter } from './testing/memory-quota-counter.js';
import {
  MemoryPayloadStore,
  MemoryRunStore,
  StaticAgentRegistry,
} from './testing/memory-stores.js';

// The gateway over HTTP (Milestone 2 task 17): sign-in, the strict body,
// the problem shape and a run row for every accepted call. Fakes only.

const ISSUER = 'http://localhost:8180/realms/ivu';
const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const VERSION = '019b2a00-0000-7000-8000-000000000003';
const API_REQUEST = '019b2a00-0000-7000-8000-0000000000ff';

const SCOPE = {
  tenantId: TENANT,
  personId: STUDENT,
  studentId: STUDENT,
  purpose: 'tutoring',
} as const;

const body = {
  agentConfigVersionId: VERSION,
  messages: [{ role: 'user', content: 'What is a prime number?' }],
};

let app: NestFastifyApplication;
let runs: MemoryRunStore;
let token: (azp?: string) => Promise<string>;
let scopes: ScopeTokenKit;
let replays: MemoryScopeReplayGuard;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  token = (azp = 'ivu-ai-gateway-caller') =>
    new SignJWT({ typ: 'Bearer', azp })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
      .setIssuer(ISSUER)
      .setAudience('ivu-ai-gateway')
      .setSubject('service-account-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  runs = new MemoryRunStore();
  scopes = await scopeTokenKit();
  const gateway = new ModelGateway({
    registry: new StaticAgentRegistry([
      { id: VERSION, provider: 'fake', modelId: 'fake-tutor-1', purposes: ['tutoring'] },
    ]),
    providers: new Map([['fake', new FakeModelProvider()]]),
    quota: new TenantQuota(new MemoryQuotaCounter(), {
      callsPerMinute: 100,
      tokensPerDay: 100_000,
    }),
    idempotency: new MemoryIdempotencyStore(),
    payloads: new MemoryPayloadStore(),
    runs,
    providerPolicy: { timeoutMs: 1_000, maxAttempts: 1 },
  });
  const verifier = new ServiceTokenVerifier({
    issuer: ISSUER,
    audience: 'ivu-ai-gateway',
    callerClientIds: ['ivu-ai-gateway-caller'],
    algorithms: ['RS256'],
    clockToleranceSeconds: 10,
    maxTokenAgeSeconds: 300,
    keySet: createLocalJWKSet({ keys: [jwk] }),
  });
  const scopeVerifier = new CallScopeVerifier({ keys: scopes.jwks, clockToleranceSeconds: 5 });
  replays = new MemoryScopeReplayGuard();
  app = await createGatewayApp(
    { gateway, verifier, scopes: scopeVerifier, replays },
    { logger: false },
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app.close();
});

let keyNo = 0;

/** POSTs a call with a fresh idempotency key and the tutoring scope, unless the headers name others. */
async function post(payload: unknown, headers: Record<string, string> = {}) {
  keyNo += 1;
  const idempotencyKey =
    headers['idempotency-key'] ?? `http-key-${keyNo.toString().padStart(6, '0')}`;
  const scope =
    headers['x-ivu-call-scope'] ??
    (await scopes.sign(SCOPE, { binding: { idempotencyKey, body: payload } }));
  return app.inject({
    method: 'POST',
    url: '/v1/model-calls',
    payload: payload as object,
    headers: { ...headers, 'idempotency-key': idempotencyKey, 'x-ivu-call-scope': scope },
  });
}

describe('AI gateway HTTP (Milestone 2 task 17)', () => {
  it('answers a signed-in caller and records the run with the caller request id', async () => {
    const response = await post(body, {
      authorization: `Bearer ${await token()}`,
      'x-request-id': API_REQUEST,
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers['x-request-id']).toBe(API_REQUEST);
    const answer = response.json<{ runId: string; modelId: string }>();
    expect(answer.modelId).toBe('fake-tutor-1');
    expect(runs.runs.at(-1)).toMatchObject({ id: answer.runId, correlationId: API_REQUEST });
  });

  it('refuses a call without a token, or from a client off the allow-list', async () => {
    const before = runs.runs.length;
    const anonymous = await post(body);
    const stranger = await post(body, { authorization: `Bearer ${await token('ivu-worker')}` });
    for (const response of [anonymous, stranger]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ type: 'about:blank', code: 'unauthenticated' });
    }
    expect(runs.runs.length).toBe(before);
  });

  it('refuses a body that picks a model, without echoing values', async () => {
    const response = await post(
      { ...body, modelId: 'secret-model' },
      { authorization: `Bearer ${await token()}` },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_failed' });
    expect(response.body).not.toContain('secret-model');
  });

  it('answers an unapproved version with the refusal code and records it', async () => {
    const response = await post(
      { ...body, agentConfigVersionId: '019b2a00-0000-7000-8000-000000000009' },
      { authorization: `Bearer ${await token()}` },
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'agent_config_not_approved' });
    expect(runs.runs.at(-1)).toMatchObject({ outcome: 'refused' });
  });

  it('requires an idempotency key and refuses a replay', async () => {
    const authorization = `Bearer ${await token()}`;
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/model-calls',
      payload: body,
      headers: { authorization, 'x-ivu-call-scope': await scopes.sign(SCOPE) },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ code: 'idempotency_key_required' });

    const headers = { authorization, 'idempotency-key': 'replay-key-000001' };
    expect((await post(body, headers)).statusCode).toBe(201);
    const replay = await post(body, headers);
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toMatchObject({ code: 'idempotency_replayed' });
  });

  it('takes the scope only from the signed token (task 18a)', async () => {
    const authorization = `Bearer ${await token()}`;
    const other = '019b2a00-0000-7000-8000-00000000000b';
    const unsigned = await post(body, { authorization, 'x-ivu-call-scope': '' });
    expect(unsigned.statusCode).toBe(401);
    expect(unsigned.json()).toMatchObject({ code: 'call_scope_invalid' });

    const inBody = await post({ ...body, tenantId: other }, { authorization });
    expect(inBody.statusCode).toBe(400);

    const foreign = await scopeTokenKit();
    const forged = await post(body, {
      authorization,
      'x-ivu-call-scope': await foreign.sign({ ...SCOPE, tenantId: other }),
    });
    expect(forged.statusCode).toBe(401);

    const signed = await post(body, { authorization });
    expect(signed.statusCode).toBe(201);
    expect(runs.runs.at(-1)).toMatchObject({ tenantId: TENANT, studentId: STUDENT });
  });

  it('accepts a scope token only for its own request, and only once (task 18a)', async () => {
    const authorization = `Bearer ${await token()}`;
    const key = 'bound-key-000001';
    const otherBody = await scopes.sign(SCOPE, {
      binding: { idempotencyKey: key, body: { ...body, maxOutputTokens: 9 } },
    });
    const otherKey = await scopes.sign(SCOPE, {
      binding: { idempotencyKey: 'other-key-0001', body },
    });
    const otherCaller = await scopes.sign(SCOPE, {
      binding: { callerClientId: 'ivu-other-caller', idempotencyKey: key, body },
    });
    for (const scope of [otherBody, otherKey, otherCaller]) {
      const response = await post(body, {
        authorization,
        'idempotency-key': key,
        'x-ivu-call-scope': scope,
      });
      expect(response.statusCode).toBe(401);
    }

    const once = await scopes.sign(SCOPE, { binding: { idempotencyKey: 'once-key-000001', body } });
    const first = await post(body, {
      authorization,
      'idempotency-key': 'once-key-000001',
      'x-ivu-call-scope': once,
    });
    expect(first.statusCode).toBe(201);
    const replay = await post(body, {
      authorization,
      'idempotency-key': 'once-key-000001',
      'x-ivu-call-scope': once,
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'call_scope_invalid' });
    // Kept for the whole acceptance window: 60 s, twice the 5 s skew, 5 s margin.
    expect(replays.lastTtlMs).toBe(75_000);
  });

  it('refuses the call when the replay guard cannot answer (fail closed)', async () => {
    replays.failing = true;
    try {
      const response = await post(body, { authorization: `Bearer ${await token()}` });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: 'call_scope_unavailable' });
    } finally {
      replays.failing = false;
    }
  });

  it('serves the health check without sign-in', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.json()).toEqual({ status: 'ok' });
  });
});
