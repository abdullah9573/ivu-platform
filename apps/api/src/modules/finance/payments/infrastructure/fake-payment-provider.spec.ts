import { PaymentError } from '../domain/payment-error.js';
import { WebhookRefusedError } from '../domain/webhook-signature.js';
import { createPaymentProvider } from './payment-provider-factory.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
  type FakeWebhookEvent,
} from './fake-payment-provider.js';

// The fake payment provider (Milestone 1 task 31, Q-7): development and test
// only, and its webhooks go through the real signature rules. Fake data.

const SECRET = 'example-webhook-secret-for-tests-only-0000';
const NOW = new Date('2027-01-10T09:00:00Z');
const SESSION = '019b2a31-0000-7000-8000-000000000001';

function fake(): FakePaymentProvider {
  return new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now: () => NOW,
  });
}

const completed = {
  id: 'evt_example_1',
  type: 'checkout.session.completed',
  account: 'acct_example_hq',
  data: {
    session: 'fake_cs_1',
    reference: SESSION,
    payment: 'fake_pi_1',
    amount_minor: '105000',
    currency: 'PKR',
    captured_at: String(Math.floor(NOW.getTime() / 1000) - 60),
  },
};

describe('fake payment provider (Q-7)', () => {
  it('answers a repeated refund id with the same refund (M1-54: no second refund)', async () => {
    const request = {
      refundId: '019b2a54-0000-7000-8000-000000000001',
      accountRef: 'acct_example_hq',
      configSecretRef: 'ivu/payments/fake/example',
      paymentRef: 'fake_pi_1',
      amountMinor: 75_000n,
      currency: 'PKR',
    };
    const first = await fake().createRefund(request);
    expect(first).toEqual({
      providerRefundRef: 'fake_re_019b2a54000070008000000000000001',
      status: 'succeeded',
      completedAt: NOW,
    });
    expect(await fake().createRefund(request)).toEqual(first);
    const pending = new FakePaymentProvider({
      nodeEnv: 'test',
      webhookSecret: SECRET,
      toleranceSeconds: 300,
      now: () => NOW,
      refundOutcome: () => 'pending',
    });
    expect(await pending.createRefund(request)).toMatchObject({
      status: 'pending',
      completedAt: null,
    });
  });

  it('refuses to be built outside development and test', () => {
    expect(
      () =>
        new FakePaymentProvider({
          nodeEnv: 'production',
          webhookSecret: SECRET,
          toleranceSeconds: 300,
        }),
    ).toThrow(PaymentError);
  });

  it('is `none` without a provider: checkout answers not configured', async () => {
    const none = createPaymentProvider({
      NODE_ENV: 'production',
      PAYMENT_PROVIDER: 'none',
      PAYMENT_WEBHOOK_SECRET: undefined,
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 300,
    });
    expect(none.provider).toBe('none');
    await expect(none.createCheckoutSession({} as never)).rejects.toThrow(PaymentError);
    await expect(none.createRefund({} as never)).rejects.toThrow(PaymentError);
  });

  it('answers the same session for the same session id (provider idempotency)', async () => {
    const request = {
      sessionId: SESSION,
      accountRef: 'acct_example_hq',
      configSecretRef: 'ivu/payments/fake/hq',
      invoiceNumber: 'INV-2027-000001',
      amountMinor: 105_000n,
      currency: 'PKR',
      returnPath: `/app/fees/return?session=${SESSION}`,
    };
    const first = await fake().createCheckoutSession(request);
    const second = await fake().createCheckoutSession(request);
    expect(second).toEqual(first);
    expect(first.checkoutUrl).toBe(request.returnPath);
  });

  it('turns a verified completed event into a provider-neutral event', () => {
    const { body, headers } = signedFakeWebhook(SECRET, completed, NOW);
    expect(fake().verifyWebhook(body, headers, NOW)).toEqual({
      providerEventId: 'evt_example_1',
      eventType: 'checkout.session.completed',
      kind: 'checkout_completed',
      accountRef: 'acct_example_hq',
      checkoutSessionId: SESSION,
      paymentRef: 'fake_pi_1',
      capturedAt: new Date(NOW.getTime() - 60_000),
      amountMinor: 105_000n,
      currency: 'PKR',
    });
  });

  it('checks the signature before it parses anything', () => {
    const { headers } = signedFakeWebhook(SECRET, completed, NOW);
    const garbage = Buffer.from('not json at all');
    expect(() => fake().verifyWebhook(garbage, headers, NOW)).toThrow(
      new WebhookRefusedError('signature_invalid'),
    );
  });

  it('refuses a signed body that is not a valid event', () => {
    const { body, headers } = signedFakeWebhook(
      SECRET,
      { ...completed, data: { ...completed.data, amount_minor: '1.5' } },
      NOW,
    );
    expect(() => fake().verifyWebhook(body, headers, NOW)).toThrow(
      new WebhookRefusedError('payload_invalid'),
    );
  });

  it('refuses a completed event without its capture time', () => {
    const data: FakeWebhookEvent['data'] = { ...completed.data };
    delete data.captured_at;
    const { body, headers } = signedFakeWebhook(SECRET, { ...completed, data }, NOW);
    expect(() => fake().verifyWebhook(body, headers, NOW)).toThrow(
      new WebhookRefusedError('payload_invalid'),
    );
  });

  it('refuses a repeated signature header as missing', () => {
    const { body, headers } = signedFakeWebhook(SECRET, completed, NOW);
    const sig = headers['ivu-fake-signature']!;
    expect(() => fake().verifyWebhook(body, { 'ivu-fake-signature': [sig, sig] }, NOW)).toThrow(
      new WebhookRefusedError('signature_missing'),
    );
  });
});
