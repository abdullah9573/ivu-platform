import type { Database } from '../../../../platform/index.js';
import { MemoryCacheStore } from '../../../../platform/cache/testing/memory-cache-store.js';
import { PaymentError } from '../domain/payment-error.js';
import { FakePaymentProvider, signedFakeWebhook } from '../infrastructure/fake-payment-provider.js';
import { isAuditedCount, type WebhookRefusalAudit } from './webhook-refusals.js';
import { receiveWebhook, type WebhookDeps } from './webhooks.js';

// The order of the webhook checks (Milestone 1 task 31; threat model INT-1,
// AUD-7; database design D6): the signature, then the rate limit on
// verified requests, both before any account lookup, and a refused request
// never reaches the database. The lookup and the refusal audit are replaced
// by recorders here; the database path is in payments.int.spec.ts. Fake
// secret, clock and data.

const SECRET = 'example-webhook-secret-for-tests-only-0000';
const NOW = new Date('2027-01-10T09:00:00Z');

const event = {
  id: 'evt_example_1',
  type: 'checkout.session.completed',
  account: 'acct_example_hq',
  data: {
    payment: 'fake_pi_1',
    amount_minor: '1000',
    currency: 'PKR',
    captured_at: String(Math.floor(NOW.getTime() / 1000)),
  },
};

function codeOf(error: unknown): string | undefined {
  return error instanceof PaymentError ? error.code : undefined;
}

function setup(limit = 100) {
  const lookups: string[] = [];
  const refusals: string[] = [];
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
  });
  const verify = vi.spyOn(provider, 'verifyWebhook');
  const deps: WebhookDeps = {
    // Never touched by a refused request: any use fails the test.
    db: new Proxy({}, { get: () => expect.unreachable('database used') }) as unknown as Database,
    provider,
    counters: new MemoryCacheStore(() => NOW),
    ratePerMinute: limit,
    refusals: {
      record: (_provider: string, reason: string) => {
        refusals.push(reason);
        return Promise.resolve();
      },
    } as unknown as WebhookRefusalAudit,
    now: () => NOW,
    lookupAccount: (_db, _provider, accountRef) => {
      lookups.push(accountRef);
      return Promise.resolve(undefined);
    },
  };
  return { deps, lookups, refusals, verify };
}

describe('payment webhook checks, in order (INT-1, AUD-7)', () => {
  it('refuses a bad signature before any lookup, and counts the refusal', async () => {
    const { deps, lookups, refusals } = setup();
    const { body, headers } = signedFakeWebhook(
      'a-forger-secret-of-the-right-length-0000',
      event,
      NOW,
    );

    const error = await receiveWebhook(deps, 'fake', body, headers).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_refused');
    expect(lookups).toEqual([]);
    expect(refusals).toEqual(['signature_invalid']);
  });

  it('refuses a request without a signature before any lookup', async () => {
    const { deps, lookups, refusals } = setup();
    const { body } = signedFakeWebhook(SECRET, event, NOW);

    const error = await receiveWebhook(deps, 'fake', body, {}).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_refused');
    expect(lookups).toEqual([]);
    expect(refusals).toEqual(['signature_missing']);
  });

  it('applies the rate limit to verified requests, before the lookup', async () => {
    const { deps, lookups, refusals } = setup(1);
    const { body, headers } = signedFakeWebhook(SECRET, event, NOW);
    await receiveWebhook(deps, 'fake', body, headers).catch(() => undefined);
    lookups.length = 0;
    refusals.length = 0;

    const error = await receiveWebhook(deps, 'fake', body, headers).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_rate_limited');
    expect(lookups).toEqual([]);
    expect(refusals).toEqual(['rate_limited']);
  });

  it('never lets a flood of forged requests block a genuine one', async () => {
    const { deps, lookups } = setup(2);
    const forged = signedFakeWebhook('a-forger-secret-of-the-right-length-0000', event, NOW);
    for (let i = 0; i < 10; i += 1) {
      const error = await receiveWebhook(deps, 'fake', forged.body, forged.headers).catch(
        (e: unknown) => e,
      );
      expect(codeOf(error)).toBe('finance.webhook_refused');
    }
    const genuine = signedFakeWebhook(SECRET, event, NOW);

    await receiveWebhook(deps, 'fake', genuine.body, genuine.headers).catch(() => undefined);

    // It passed the limit and reached the lookup.
    expect(lookups).toEqual(['acct_example_hq']);
  });

  it('still refuses with the fixed code when the refusal audit fails', async () => {
    const { deps } = setup();
    const failing: WebhookDeps = {
      ...deps,
      refusals: {
        record: () => Promise.reject(new Error('audit down')),
      } as unknown as WebhookRefusalAudit,
    };
    const { body } = signedFakeWebhook(SECRET, event, NOW);

    const error = await receiveWebhook(failing, 'fake', body, {}).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_refused');
  });

  it('answers an unknown provider with 404 and checks nothing else', async () => {
    const { deps, lookups, verify } = setup();
    const { body, headers } = signedFakeWebhook(SECRET, event, NOW);

    const error = await receiveWebhook(deps, 'stripe', body, headers).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_provider_unknown');
    expect(verify).not.toHaveBeenCalled();
    expect(lookups).toEqual([]);
  });

  it('looks up only the verified account reference; an unknown one is refused', async () => {
    const { deps, lookups, refusals } = setup();
    const { body, headers } = signedFakeWebhook(SECRET, event, NOW);

    const error = await receiveWebhook(deps, 'fake', body, headers).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_refused');
    expect(lookups).toEqual(['acct_example_hq']);
    expect(refusals).toEqual(['account_unknown']);
  });
});

describe('capture time (task 31, payment date)', () => {
  it('refuses a capture time more than five minutes in the future, before any lookup', async () => {
    const { deps, lookups, refusals } = setup();
    const future = {
      ...event,
      data: { ...event.data, captured_at: String(Math.floor(NOW.getTime() / 1000) + 301) },
    };
    const { body, headers } = signedFakeWebhook(SECRET, future, NOW);

    const error = await receiveWebhook(deps, 'fake', body, headers).catch((e: unknown) => e);

    expect(codeOf(error)).toBe('finance.webhook_refused');
    expect(lookups).toEqual([]);
    expect(refusals).toEqual(['payload_invalid']);
  });
});

describe('aggregated refusal audit (AUD-7)', () => {
  it('audits the 1st, 10th, 100th, ... refusal of a window only', () => {
    const audited = Array.from({ length: 1000 }, (_, i) => i + 1).filter(isAuditedCount);
    expect(audited).toEqual([1, 10, 100, 1000]);
    expect(isAuditedCount(0)).toBe(false);
  });
});
