import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Database } from '../../../../platform/index.js';
import { MemoryCacheStore } from '../../../../platform/cache/testing/memory-cache-store.js';
import { ResponseContractInterceptor } from '../../../../platform/http/api-contract.js';
import { configureApiApp } from '../../../../platform/http/api-app.js';
import { createFastifyAdapter } from '../../../../platform/http/fastify-adapter.js';
import type { WebhookRefusalAudit } from '../application/webhook-refusals.js';
import type { WebhookDeps } from '../application/webhooks.js';
import { FakePaymentProvider, signedFakeWebhook } from '../infrastructure/fake-payment-provider.js';
import {
  PaymentWebhooksController,
  WEBHOOK_BODY_LIMIT_BYTES,
  WEBHOOK_DEPS,
} from './payment-webhooks.controller.js';

// The webhook route over HTTP (Milestone 1 task 31; threat model INT-1,
// API-4): the body cap is applied while Fastify reads the body, before the
// signature is computed; the body reaches the handler as the exact raw
// bytes; only JSON is accepted. The account lookup is a recorder that
// matches nothing (the database path is in payments.int.spec.ts).

const SECRET = 'example-webhook-secret-for-tests-only-0000';
const NOW = new Date('2027-01-10T09:00:00Z');

describe('payment webhook route (INT-1, API-4)', () => {
  let app: NestFastifyApplication;
  const lookups: string[] = [];
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
  });
  const verify = vi.spyOn(provider, 'verifyWebhook');

  beforeAll(async () => {
    const deps: WebhookDeps = {
      db: {} as Database,
      provider,
      counters: new MemoryCacheStore(() => NOW),
      ratePerMinute: 1000,
      refusals: { record: () => Promise.resolve() } as unknown as WebhookRefusalAudit,
      now: () => NOW,
      lookupAccount: (_db, _provider, accountRef) => {
        lookups.push(accountRef);
        return Promise.resolve(undefined);
      },
    };
    @Module({
      controllers: [PaymentWebhooksController],
      providers: [{ provide: WEBHOOK_DEPS, useValue: deps }],
    })
    class ProbeModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [ProbeModule],
      providers: [{ provide: APP_INTERCEPTOR, useClass: ResponseContractInterceptor }],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: ['http://localhost:3100'] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    verify.mockClear();
    lookups.length = 0;
  });

  afterAll(async () => {
    await app.close();
  });

  const event = {
    id: 'evt_example_1',
    type: 'checkout.session.expired',
    account: 'acct_example_hq',
    data: {},
  };

  it('refuses a body over the size cap with 413 before the signature is checked', async () => {
    const big = { ...event, data: { session: 'x'.repeat(100) } };
    const { headers } = signedFakeWebhook(SECRET, big, NOW);
    const response = await app.inject({
      method: 'POST',
      url: '/v1/payment-webhooks/fake',
      headers,
      payload: Buffer.alloc(WEBHOOK_BODY_LIMIT_BYTES + 1, 0x20),
    });

    expect(response.statusCode).toBe(413);
    expect(verify).not.toHaveBeenCalled();
    expect(lookups).toEqual([]);
  });

  it('hands the handler the exact signed bytes (whitespace and key order kept)', async () => {
    const body = Buffer.from(`{ "type":"checkout.session.expired",  "id":"evt_example_2",
      "account":"acct_example_hq", "data":{} }`);
    const t = Math.floor(NOW.getTime() / 1000);
    const { webhookSignatureHeader } = await import('../domain/webhook-signature.js');
    const response = await app.inject({
      method: 'POST',
      url: '/v1/payment-webhooks/fake',
      headers: {
        'content-type': 'application/json',
        'ivu-fake-signature': webhookSignatureHeader(SECRET, t, body),
      },
      payload: body,
    });

    // The signature matched, so the lookup ran; it matched no account.
    expect(lookups).toEqual(['acct_example_hq']);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'finance.webhook_refused' });
  });

  it('ignores a tenant named in the query or a header: only the signed account counts', async () => {
    const { body, headers } = signedFakeWebhook(SECRET, event, NOW);
    await app.inject({
      method: 'POST',
      url: '/v1/payment-webhooks/fake?tenantId=019b2a00-0000-7000-8000-000000000001',
      headers: { ...headers, 'x-tenant-id': '019b2a00-0000-7000-8000-000000000001' },
      payload: body,
    });

    expect(lookups).toEqual(['acct_example_hq']);
  });

  it('refuses a body that is not JSON before the signature is checked', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/payment-webhooks/fake',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
    });

    // Not raw JSON bytes: refused as an invalid payload, never verified.
    expect(response.statusCode).toBe(400);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses a bad signature with 400 and never looks up an account', async () => {
    const { body, headers } = signedFakeWebhook(
      'a-forger-secret-of-the-right-length-0000',
      event,
      NOW,
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/payment-webhooks/fake',
      headers,
      payload: body,
    });

    expect(response.statusCode).toBe(400);
    expect(lookups).toEqual([]);
  });
});
