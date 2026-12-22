import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  CheckoutSessionParamsSchema,
  CheckoutSessionSchema,
  CheckoutStartSchema,
  StartCheckoutRequestSchema,
  StudentInvoiceParamsSchema,
  type CheckoutSession,
  type CheckoutStart,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
} from '../../../../platform/index.js';
import { GuardResultMissingError } from '../../shared/application/finance-access.js';
import { readCheckoutSession, startCheckout, type Payer } from '../application/checkout.js';
import type { PaymentProvider } from '../domain/payment-provider.js';

// The student's own hosted checkout (Milestone 1 task 31; CMS-FIN-02;
// HEF-03, Decisions 16; screens in task 44). Both routes have the self rule
// `finance.self.pay`: any signed-in, active person, and the database's
// definers show and charge only invoices billed to that person (another
// person's invoice or session answers 404, TEN-01). The amount, the payer,
// the book and the provider never come from the body (API-1): the body
// carries only what the student confirmed, which must still match.

/** Injection token of the process's PaymentProvider (task 31). */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** Path of one of the student's invoices. */
export class StudentInvoiceParamsDto extends createZodDto(StudentInvoiceParamsSchema) {}
/** Path of one of the student's checkouts. */
export class CheckoutSessionParamsDto extends createZodDto(CheckoutSessionParamsSchema) {}
/** Body of POST .../checkout-sessions. */
export class StartCheckoutDto extends createZodDto(StartCheckoutRequestSchema) {}

const START_BODY_BYTES = 1024;

function payerOf(principal: Principal | undefined): Payer {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  return { personId: principal.personId };
}

/** The signed-in student's own checkouts. */
@Controller('students/me')
export class CheckoutController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  @Post('invoices/:invoiceId/checkout-sessions')
  @Idempotent()
  @BodyLimit(START_BODY_BYTES)
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Open the hosted checkout of the caller`s own issued invoice for an allowed amount',
    status: 201,
    response: CheckoutStartSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async start(
    @Param() params: StudentInvoiceParamsDto,
    @Body() body: StartCheckoutDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CheckoutStart>> {
    if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
    const started = await startCheckout(
      { db: this.api.writer, provider: this.provider },
      payerOf(principal),
      idempotency,
      params.invoiceId,
      body,
    );
    return idempotentResponse(started.outcome, started.start);
  }

  @Get('checkout-sessions/:sessionId')
  @SelfPermission('finance.self.pay')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Where the caller`s own checkout stands (posted only after the signed webhook)',
    status: 200,
    response: CheckoutSessionSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: CheckoutSessionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<CheckoutSession> {
    return readCheckoutSession(this.api.writer, payerOf(principal), params.sessionId);
  }
}
