import { Controller, Headers, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  PaymentWebhookAckSchema,
  PaymentWebhookParamsSchema,
  type PaymentWebhookAck,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import { ApiRoute, BodyLimit, PublicRoute } from '../../../../platform/index.js';
import { paymentRefusalsMapped } from '../application/payment-access.js';
import { receiveWebhook, type WebhookDeps } from '../application/webhooks.js';

// The payment provider's webhook (Milestone 1 task 31; CMS-FIN-02, FINF-04;
// database design D6 "Webhooks"; threat model INT-1, AUD-7). A public
// route: the caller is the provider, authenticated only by the signature
// over the raw body (application/webhooks.ts has the order of checks). The
// body arrives as raw bytes (never parsed before the signature matched) and
// is capped at WEBHOOK_BODY_LIMIT_BYTES while Fastify reads it, so a larger
// body is refused with 413 before the signature is even computed. Nothing in
// the URL, query or headers besides the signature decides anything: the
// tenant comes only from the verified provider account.

/** Injection token of the webhook dependencies (task 31). */
export const WEBHOOK_DEPS = Symbol('WEBHOOK_DEPS');

/** Path of POST /v1/payment-webhooks/{provider}. */
export class PaymentWebhookParamsDto extends createZodDto(PaymentWebhookParamsSchema) {}

/** Provider events are a few kilobytes; 64 KiB leaves room and caps a flood. */
export const WEBHOOK_BODY_LIMIT_BYTES = 64 * 1024;

@PublicRoute()
@Controller('payment-webhooks')
export class PaymentWebhooksController {
  constructor(@Inject(WEBHOOK_DEPS) private readonly deps: WebhookDeps) {}

  @Post(':provider')
  @HttpCode(200)
  @BodyLimit(WEBHOOK_BODY_LIMIT_BYTES, { rawBody: true })
  @ApiRoute({
    summary: 'Receive a signed payment provider webhook (verified before anything is stored)',
    status: 200,
    response: PaymentWebhookAckSchema,
    errors: [404, 413, 415, 503],
  })
  async receive(
    @Param() params: PaymentWebhookParamsDto,
    // The raw bytes (route config `rawBody`), read from the request rather
    // than @Body(): no DTO may parse them before the signature matched.
    @Req() request: { readonly body?: unknown },
    @Headers() headers: Record<string, string | string[] | undefined>,
  ): Promise<PaymentWebhookAck> {
    await paymentRefusalsMapped(() =>
      receiveWebhook(this.deps, params.provider, request.body as Buffer, headers),
    );
    return { received: true };
  }
}
