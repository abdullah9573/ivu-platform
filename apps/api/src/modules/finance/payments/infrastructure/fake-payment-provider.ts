import * as z from 'zod';
import { PaymentError } from '../domain/payment-error.js';
import type {
  CheckoutRequest,
  OpenedCheckout,
  PaymentProvider,
  ProviderRefund,
  RefundRequest,
  VerifiedWebhookEvent,
  WebhookEventKind,
} from '../domain/payment-provider.js';
import {
  WebhookRefusedError,
  verifyWebhookSignature,
  webhookSignatureHeader,
} from '../domain/webhook-signature.js';

// The fake payment provider (Milestone 1 task 31, Q-7). It stands in for a
// hosted checkout with signed webhooks until the owner chooses the provider:
// the "hosted page" is the portal's own return path, and its webhooks use the
// same signature scheme as the real ones (HMAC-SHA256 over `<t>.<body>`,
// header `ivu-fake-signature`), so the whole receive path (size cap, rate
// limit, signature, account lookup, posting) runs for real in development
// and tests. A stand-in: it refuses to be built unless the validated config
// says development or test, and the API config refuses PAYMENT_PROVIDER=fake
// in production too (Milestone 1 rule "fakes never reach production").

/** The header of the fake's signature. */
export const FAKE_SIGNATURE_HEADER = 'ivu-fake-signature';

/** How long a fake checkout stays open. */
const FAKE_CHECKOUT_TTL_MS = 30 * 60_000;

const REF = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);

/** The fake's event body (a small, strict copy of the common provider shape). */
const FakeEventSchema = z.strictObject({
  id: REF,
  type: z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/),
  account: REF,
  data: z.strictObject({
    session: REF.optional(),
    reference: z.uuid().optional(),
    payment: REF.optional(),
    amount_minor: z
      .string()
      .regex(/^[1-9][0-9]{0,14}$/)
      .optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    // Unix seconds, as providers send times.
    captured_at: z
      .string()
      .regex(/^[1-9][0-9]{8,10}$/)
      .optional(),
  }),
});

/** A fake event body, as tests and local tools build it. */
export type FakeWebhookEvent = z.infer<typeof FakeEventSchema>;

const KINDS: Readonly<Record<string, WebhookEventKind>> = {
  'checkout.session.completed': 'checkout_completed',
  'checkout.session.expired': 'checkout_expired',
  'checkout.session.async_payment_failed': 'checkout_failed',
};

/** Options of the fake provider. */
export interface FakePaymentProviderOptions {
  /** The validated NODE_ENV; anything but development or test is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
  /** PAYMENT_WEBHOOK_SECRET. */
  readonly webhookSecret: string;
  /** PAYMENT_WEBHOOK_TOLERANCE_SECONDS. */
  readonly toleranceSeconds: number;
  /** The clock of the checkout expiry and refund completion; tests inject one. */
  readonly now?: () => Date;
  /**
   * How the fake answers a refund (task 54); `succeeded` at once by default.
   * Tests pass their own to play a pending or refused refund.
   */
  readonly refundOutcome?: (request: RefundRequest) => ProviderRefund['status'];
}

/** The fake hosted checkout and signed webhooks (development and test only). */
export class FakePaymentProvider implements PaymentProvider {
  readonly provider = 'fake';
  private readonly now: () => Date;

  constructor(private readonly options: FakePaymentProviderOptions) {
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new PaymentError('finance.payment_outside_development');
    }
    this.now = options.now ?? (() => new Date());
  }

  createCheckoutSession(request: CheckoutRequest): Promise<OpenedCheckout> {
    // Deterministic per session id: a repeated request answers the same session.
    return Promise.resolve({
      providerSessionRef: `fake_cs_${request.sessionId.replaceAll('-', '')}`,
      checkoutUrl: request.returnPath,
      expiresAt: new Date(this.now().getTime() + FAKE_CHECKOUT_TTL_MS),
    });
  }

  createRefund(request: RefundRequest): Promise<ProviderRefund> {
    // Deterministic per refund id: a repeated request answers the same refund.
    const status = this.options.refundOutcome?.(request) ?? 'succeeded';
    return Promise.resolve({
      providerRefundRef: `fake_re_${request.refundId.replaceAll('-', '')}`,
      status,
      completedAt: status === 'succeeded' ? this.now() : null,
    });
  }

  verifyWebhook(
    rawBody: Buffer,
    headers: Readonly<Record<string, string | string[] | undefined>>,
    now: Date,
  ): VerifiedWebhookEvent {
    const header = headers[FAKE_SIGNATURE_HEADER];
    verifyWebhookSignature({
      secret: this.options.webhookSecret,
      // A repeated header is ambiguous: refused as missing.
      header: typeof header === 'string' ? header : undefined,
      body: rawBody,
      now,
      toleranceSeconds: this.options.toleranceSeconds,
    });
    // Parsed only after the signature matched (INT-1).
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new WebhookRefusedError('payload_invalid');
    }
    const parsed = FakeEventSchema.safeParse(json);
    if (!parsed.success) throw new WebhookRefusedError('payload_invalid');
    const event = parsed.data;
    const kind = KINDS[event.type] ?? 'other';
    if (
      kind === 'checkout_completed' &&
      (event.data.payment === undefined ||
        event.data.amount_minor === undefined ||
        event.data.currency === undefined ||
        event.data.captured_at === undefined)
    ) {
      throw new WebhookRefusedError('payload_invalid');
    }
    return {
      providerEventId: event.id,
      eventType: event.type,
      kind,
      accountRef: event.account,
      checkoutSessionId: event.data.reference ?? null,
      paymentRef: event.data.payment ?? null,
      capturedAt:
        event.data.captured_at === undefined
          ? null
          : new Date(Number(event.data.captured_at) * 1000),
      amountMinor: event.data.amount_minor === undefined ? null : BigInt(event.data.amount_minor),
      currency: event.data.currency ?? null,
    };
  }
}

/**
 * A signed fake webhook (body and headers), for tests and local tools that
 * play the provider: the same bytes the provider would send.
 */
export function signedFakeWebhook(
  secret: string,
  event: FakeWebhookEvent,
  at: Date,
): { readonly body: Buffer; readonly headers: Record<string, string> } {
  const body = Buffer.from(JSON.stringify(event), 'utf8');
  const timestamp = Math.floor(at.getTime() / 1000);
  return {
    body,
    headers: {
      'content-type': 'application/json',
      [FAKE_SIGNATURE_HEADER]: webhookSignatureHeader(secret, timestamp, body),
    },
  };
}
