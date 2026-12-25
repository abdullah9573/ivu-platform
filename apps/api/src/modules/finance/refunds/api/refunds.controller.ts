import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideRefundRequestSchema,
  ListRefundsQuerySchema,
  PaymentRefundParamsSchema,
  RefundPageSchema,
  RefundParamsSchema,
  RefundSchema,
  RefundTenantParamsSchema,
  RequestRefundRequestSchema,
  RequestWithdrawalCreditNoteRequestSchema,
  InvoiceParamsSchema,
  CreditNoteSchema,
  type CreditNote,
  type Refund,
  type RefundPage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
  RequireStepUp,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { FINANCE_CLOCK } from '../../invoices/api/invoices.controller.js';
import { PAYMENT_PROVIDER } from '../../payments/api/checkout.controller.js';
import type { PaymentProvider } from '../../payments/domain/payment-provider.js';
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  decideRefund,
  listRefunds,
  readRefund,
  requestRefund,
  sendRefund,
} from '../application/refunds.js';
import { requestWithdrawalRestCreditNote } from '../application/withdrawal-rest-note.js';

// Refund routes of one book (Milestone 1 task 54; CMS-FIN-03, FINF-04,
// REG-06; SEC-02, TEN-01; threat model API-1, API-2, API-4). Each route
// checks its permission on the book in the path (404 outside the caller's
// subtree). A finance officer (`finance.refund.request`: finance_officer
// for a franchise book, hq_finance_officer for the HQ book) requests a
// refund; a finance approver (`finance.refund.approve`: finance_approver
// for its own franchise, hq_finance_approver for the HQ book) approves or
// rejects it after a fresh step-up sign-in, never as the requester or the
// payer (the database holds the two people and checks the permission
// again), and asks the provider again with POST .../send. Finance roles
// that read invoices read refunds. A withdrawal with nothing to refund gets
// the credit note of its unpaid rest on its own (Milestone 2 task 6
// follow-up). State changes need an Idempotency-Key; nothing is cached.

/** Path of POST .../payments/{paymentId}/refunds. */
export class PaymentRefundParamsDto extends createZodDto(PaymentRefundParamsSchema) {}
/** Path of the routes on one refund. */
export class RefundParamsDto extends createZodDto(RefundParamsSchema) {}
/** Path of the book's refund list. */
export class RefundTenantParamsDto extends createZodDto(RefundTenantParamsSchema) {}
/** Body of POST .../payments/{paymentId}/refunds. */
export class RequestRefundDto extends createZodDto(RequestRefundRequestSchema) {}
/** Body of POST .../refunds/{refundId}/decision. */
export class DecideRefundDto extends createZodDto(DecideRefundRequestSchema) {}
/** Path of POST .../invoices/{invoiceId}/withdrawal-credit-note. */
export class WithdrawalInvoiceParamsDto extends createZodDto(InvoiceParamsSchema) {}
/** Body of POST .../invoices/{invoiceId}/withdrawal-credit-note. */
export class RequestWithdrawalCreditNoteDto extends createZodDto(
  RequestWithdrawalCreditNoteRequestSchema,
) {}
/** Query of GET .../refunds. */
export class ListRefundsQueryDto extends createZodDto(ListRefundsQuerySchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 4 * 1024;

@Controller('tenants/:tenantId')
export class RefundsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(FINANCE_CLOCK) private readonly now: () => Date,
  ) {}

  @Post('payments/:paymentId/refunds')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.refund.request', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request a refund of a succeeded payment to its original payment method, within the refund rules; a second person approves it',
    status: 201,
    response: RefundSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async request(
    @Param() params: PaymentRefundParamsDto,
    @Body() body: RequestRefundDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Refund>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestRefund(this.api.writer, request, params.paymentId, body);
    return idempotentResponse(requested.outcome, requested.refund);
  }

  @Post('invoices/:invoiceId/withdrawal-credit-note')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.refund.request', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Request the credit note of a withdrawal's unpaid rest when nothing paid is refundable; a second person issues it",
    status: 201,
    response: CreditNoteSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestWithdrawalCreditNote(
    @Param() params: WithdrawalInvoiceParamsDto,
    @Body() body: RequestWithdrawalCreditNoteDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditNote>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestWithdrawalRestCreditNote(
      this.api.writer,
      request,
      params.invoiceId,
      body,
    );
    return idempotentResponse(requested.outcome, requested.creditNote);
  }

  @Get('refunds')
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "One page of the book's refunds, optionally of one status",
    status: 200,
    response: RefundPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: RefundTenantParamsDto,
    @Query() query: ListRefundsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RefundPage> {
    return listRefunds(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      query,
    );
  }

  @Get('refunds/:refundId')
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one refund with its rules, amounts and status',
    status: 200,
    response: RefundSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: RefundParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Refund> {
    return readRefund(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.refundId,
    );
  }

  @Post('refunds/:refundId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.refund.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve (and send to the provider) or reject a requested refund (fresh step-up; never its requester or payer)',
    status: 200,
    response: RefundSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: RefundParamsDto,
    @Body() body: DecideRefundDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Refund>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideRefund(
      this.api.writer,
      this.provider,
      request,
      params.refundId,
      body.action,
      this.now,
    );
    return idempotentResponse(decided.outcome, decided.refund);
  }

  @Post('refunds/:refundId/send')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.refund.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Ask the provider again about an approved or sent refund (the same refund id: never sent twice)',
    status: 200,
    response: RefundSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async send(
    @Param() params: RefundParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Refund>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const sent = await sendRefund(
      this.api.writer,
      this.provider,
      request,
      params.refundId,
      this.now,
    );
    return idempotentResponse(sent.outcome, sent.refund);
  }
}
