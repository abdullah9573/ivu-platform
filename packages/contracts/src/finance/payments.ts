import * as z from 'zod';
import { CurrencyCodeSchema } from '../common/money.js';

// Hosted checkout and signed payment webhooks (Milestone 1 task 31;
// CMS-FIN-02, FINF-04; database design D6 "Webhooks"; HEF-03, milestone
// Decisions 16; owner decision 2026-12-21). The student pays their own
// issued invoice on the provider's hosted page: card data never reaches
// IVU. The request carries the amount the student chose (between the next
// due installment and the open balance, both computed by the server) and the
// award disclosure they confirmed. The checkout is "posted" only after the signed
// webhook has posted the payment to the ledger: the browser's return from
// the provider proves nothing.

const UUID = z.uuid();
/** A positive amount of minor units (no zero, no minus), as a string. */
const PositiveMinorUnitsSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,14}$/, 'a positive integer number of minor units, as a string');
/** A non-negative amount of minor units, as a string. */
const OpenMinorUnitsSchema = z
  .string()
  .regex(/^(?:0|-?[1-9][0-9]{0,14})$/, 'an integer number of minor units, as a string');

/** Path of POST /v1/students/me/invoices/{invoiceId}/checkout-sessions. */
export const StudentInvoiceParamsSchema = z.strictObject({ invoiceId: UUID });
/** Path of the student's invoice routes. */
export type StudentInvoiceParams = z.infer<typeof StudentInvoiceParamsSchema>;

/** Path of GET /v1/students/me/checkout-sessions/{sessionId}. */
export const CheckoutSessionParamsSchema = z.strictObject({ sessionId: UUID });
/** Path of one checkout session. */
export type CheckoutSessionParams = z.infer<typeof CheckoutSessionParamsSchema>;

/**
 * Body of POST .../checkout-sessions: the amount the student chose and was
 * shown, from what is still owed on the next due installment up to the whole
 * open balance (CMS-FIN-01; the server computes both bounds itself), and the
 * program authorization whose awarding body and recognition notes they
 * confirmed ("Before you pay", HEF-03). Outside the bounds, or an award text
 * that is not the invoice's program: 409.
 */
export const StartCheckoutRequestSchema = z.strictObject({
  amountMinor: PositiveMinorUnitsSchema,
  disclosureId: UUID,
});
/** Body of POST .../checkout-sessions. */
export type StartCheckoutRequest = z.infer<typeof StartCheckoutRequestSchema>;

/**
 * A hosted checkout to send the browser to: an `https:` page of the provider,
 * or a path of the portal for the fake provider used before one is chosen (Q-7).
 */
export const CheckoutStartSchema = z.strictObject({
  sessionId: UUID,
  checkoutUrl: z
    .string()
    .max(2048)
    .regex(/^(https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/|\/[^/\\])[!-~]*$/, 'https or a site path'),
});
/** A hosted checkout to send the browser to. */
export type CheckoutStart = z.infer<typeof CheckoutStartSchema>;

/**
 * Where a checkout stands: `open` until the provider reports, `posted` once
 * the verified webhook posted the payment, or `failed` or `expired`.
 */
export const CheckoutStatusSchema = z.enum(['open', 'processing', 'posted', 'failed', 'expired']);
/** Where a checkout stands. */
export type CheckoutStatus = z.infer<typeof CheckoutStatusSchema>;

/** A checkout session as its payer sees it (GET .../checkout-sessions/{sessionId}). */
export const CheckoutSessionSchema = z.strictObject({
  sessionId: UUID,
  status: CheckoutStatusSchema,
  invoiceId: UUID,
  invoiceNumber: z.string().max(32),
  amountMinor: PositiveMinorUnitsSchema,
  currency: CurrencyCodeSchema,
  /** Set once posted. */
  receiptNumber: z.string().max(32).nullable(),
  postedAt: z.iso.datetime().nullable(),
  /** What is still owed on the invoice once posted. */
  balanceMinor: OpenMinorUnitsSchema.nullable(),
});
/** A checkout session as its payer sees it. */
export type CheckoutSession = z.infer<typeof CheckoutSessionSchema>;

/** Path of POST /v1/payment-webhooks/{provider}: the provider code only. */
export const PaymentWebhookParamsSchema = z.strictObject({
  provider: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, 'a provider code'),
});
/** Path of the webhook route. */
export type PaymentWebhookParams = z.infer<typeof PaymentWebhookParamsSchema>;

/** The answer to a verified webhook (the provider stops retrying on 200). */
export const PaymentWebhookAckSchema = z.strictObject({ received: z.literal(true) });
/** The answer to a verified webhook. */
export type PaymentWebhookAck = z.infer<typeof PaymentWebhookAckSchema>;
