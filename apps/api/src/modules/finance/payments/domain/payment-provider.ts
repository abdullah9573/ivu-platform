import { PaymentError } from './payment-error.js';

// The PaymentProvider port (Milestone 1 task 31; CMS-FIN-02, FINF-04; Q-7,
// Q-35; AGENTS.md section 4: every outside company sits behind one
// interface with a fake until the real one is chosen). Stripe Checkout where
// it serves the pilot country and legal entity, otherwise a regional gateway
// with hosted checkout and signed webhooks; the choice waits for the
// Pakistan legal entity (milestone Decisions 39, 41). Until then only the
// fake exists, and production refuses it.
//
// The port never sees card data (hosted checkout) and sees only what the
// provider needs: amounts, the invoice number and our own references.

/** A hosted checkout to open for one checkout session. */
export interface CheckoutRequest {
  /** Our checkout session id: the provider's idempotency key and client reference. */
  readonly sessionId: string;
  /** The provider account of the book (its own id at the provider). */
  readonly accountRef: string;
  /** The name of the account's API secret in the secret store (never the secret). */
  readonly configSecretRef: string;
  readonly invoiceNumber: string;
  /** The amount to charge: the server's open balance, never a browser value. */
  readonly amountMinor: bigint;
  readonly currency: string;
  /** Where the provider sends the browser back (a portal path with the session id). */
  readonly returnPath: string;
}

/** The provider's checkout. */
export interface OpenedCheckout {
  /** The provider's id of the session. */
  readonly providerSessionRef: string;
  /** The hosted page (https on the provider's host), or a portal path for the fake. */
  readonly checkoutUrl: string;
  /** When the provider stops accepting payment on it, if it says. */
  readonly expiresAt: Date | null;
}

/**
 * A refund to send to the provider (Milestone 1 task 54; CMS-FIN-03): of one
 * captured payment, back to the original payment method only.
 */
export interface RefundRequest {
  /** Our refund id: the provider's idempotency key, so a retry never refunds twice. */
  readonly refundId: string;
  /** The provider account of the payment (its own id at the provider). */
  readonly accountRef: string;
  /** The name of the account's API secret in the secret store (never the secret). */
  readonly configSecretRef: string;
  /** The provider's id of the payment being refunded. */
  readonly paymentRef: string;
  /** The approved amount, from the server's refund row. */
  readonly amountMinor: bigint;
  readonly currency: string;
}

/** Where the provider says a refund stands. */
export interface ProviderRefund {
  /** The provider's id of the refund. */
  readonly providerRefundRef: string;
  /** `pending` until the provider has moved the money; ask again later. */
  readonly status: 'pending' | 'succeeded' | 'failed';
  /** When the provider completed it, for a succeeded refund. */
  readonly completedAt: Date | null;
}

/** What a verified event means for IVU. */
export type WebhookEventKind =
  'checkout_completed' | 'checkout_expired' | 'checkout_failed' | 'other';

/** A webhook event whose signature was verified, in provider-neutral form. */
export interface VerifiedWebhookEvent {
  /** The provider's event id (kept once per account, FINF-04). */
  readonly providerEventId: string;
  /** The provider's event type as a code, for example `checkout.session.completed`. */
  readonly eventType: string;
  readonly kind: WebhookEventKind;
  /** The provider account the event belongs to: decides the tenant (02 D6). */
  readonly accountRef: string;
  /** Our checkout session id (the client reference we sent), when the event has one. */
  readonly checkoutSessionId: string | null;
  /** The provider's payment id, for a completed checkout. */
  readonly paymentRef: string | null;
  /**
   * When the provider captured the money, for a completed checkout: the
   * payment's date in the book's zone (reconciliation matches on it, task 32).
   */
  readonly capturedAt: Date | null;
  /** The amount received, for a completed checkout. */
  readonly amountMinor: bigint | null;
  readonly currency: string | null;
}

/**
 * A payment provider. A real adapter calls the provider with a short timeout
 * and never inside an open database transaction; createCheckoutSession must
 * answer a repeated session id with the same session (the provider's
 * idempotency key), so a retried checkout never opens a second page, and
 * createRefund a repeated refund id with the same refund.
 */
export interface PaymentProvider {
  /** The provider code: the webhook route's path segment and the accounts' `provider`. */
  readonly provider: string;
  createCheckoutSession(request: CheckoutRequest): Promise<OpenedCheckout>;
  /**
   * Sends a refund, or answers where an earlier one with the same refund id
   * stands (the refund id is the provider's idempotency key, task 54): a
   * repeated call never refunds twice. Throws PaymentError when the provider
   * cannot be reached; a refusal is a `failed` answer.
   */
  createRefund(request: RefundRequest): Promise<ProviderRefund>;
  /**
   * Verifies the signature over the raw body, then parses it. Throws
   * WebhookRefusedError; never returns an unverified event.
   */
  verifyWebhook(
    rawBody: Buffer,
    headers: Readonly<Record<string, string | string[] | undefined>>,
    now: Date,
  ): VerifiedWebhookEvent;
}

/** The provider of an environment without one: checkout answers 503, webhooks 404. */
export class UnconfiguredPaymentProvider implements PaymentProvider {
  readonly provider = 'none';

  createCheckoutSession(): Promise<OpenedCheckout> {
    return Promise.reject(new PaymentError('finance.payments_not_configured'));
  }

  createRefund(): Promise<ProviderRefund> {
    return Promise.reject(new PaymentError('finance.payments_not_configured'));
  }

  verifyWebhook(): VerifiedWebhookEvent {
    throw new PaymentError('finance.webhook_provider_unknown');
  }
}
