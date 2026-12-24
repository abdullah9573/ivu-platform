import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  BillingTenantParamsSchema,
  CreditNoteParamsSchema,
  CreditNoteSchema,
  DraftInvoiceRequestSchema,
  InvoicePageSchema,
  InvoiceParamsSchema,
  InvoiceSchema,
  IssueRequestSchema,
  ListInvoicesQuerySchema,
  RequestCreditNoteRequestSchema,
  type CreditNote,
  type Invoice,
  type InvoicePage,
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
  decodeIdCursor,
  idempotentResponse,
  pageOf,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { DepositFactsReader } from '../../shared/application/billed-deposit.js';
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  decideCreditNote,
  readCreditNote,
  requestCreditNote,
} from '../application/credit-notes.js';
import {
  cancelInvoice,
  draftInvoice,
  issueInvoice,
  listInvoices,
  readInvoice,
} from '../application/invoices.js';

// Invoice and credit-note routes of one book (Milestone 1 task 18;
// CMS-FIN-01, FINF-01, FINF-03, FINF-05; SEC-02, TEN-01; threat model
// API-1, API-2, API-4). Each route checks its permission on the book in
// the path (404 outside the caller's subtree). A finance officer drafts,
// issues and cancels drafts; a credit note is requested by one person and
// approved and issued by a second after a fresh step-up sign-in. State
// changes need an Idempotency-Key. Bill-to details are written encrypted
// and never returned; invoices are not cached.

/** Injection token of the key store that encrypts bill-to copies. */
export const FINANCE_KEY_STORE = Symbol('FINANCE_KEY_STORE');
/** Injection token of the clock that checks document dates. */
export const FINANCE_CLOCK = Symbol('FINANCE_CLOCK');
/** Injection token of admissions' deposit facts reader, or null (Milestone 2 task 5). */
export const DEPOSIT_FACTS = Symbol('DEPOSIT_FACTS');

/** Path of the book's routes. */
export class InvoiceTenantParamsDto extends createZodDto(BillingTenantParamsSchema) {}
/** Path of the routes on one invoice. */
export class InvoiceParamsDto extends createZodDto(InvoiceParamsSchema) {}
/** Path of the routes on one credit note. */
export class CreditNoteParamsDto extends createZodDto(CreditNoteParamsSchema) {}
/** Body of POST .../invoices. */
export class DraftInvoiceDto extends createZodDto(DraftInvoiceRequestSchema) {}
/** Body of the issue and approve routes. */
export class IssueDto extends createZodDto(IssueRequestSchema) {}
/** Body of POST .../invoices/{invoiceId}/credit-notes. */
export class RequestCreditNoteDto extends createZodDto(RequestCreditNoteRequestSchema) {}
/** Query of GET .../invoices. */
export class ListInvoicesQueryDto extends createZodDto(ListInvoicesQuerySchema) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 4 * 1024;
/** A draft: up to 100 lines and the bill-to text. */
const DRAFT_BODY = 32 * 1024;

@Controller('tenants/:tenantId')
export class InvoicesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(FINANCE_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(FINANCE_CLOCK) private readonly now: () => Date,
    @Inject(DEPOSIT_FACTS) private readonly depositFacts: DepositFactsReader | null,
  ) {}

  @Post('invoices')
  @Idempotent()
  @BodyLimit(DRAFT_BODY)
  @RequirePermission('finance.invoice.issue', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Draft an invoice priced from an approved fee version, less approved awards',
    status: 201,
    response: InvoiceSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async draft(
    @Param() params: InvoiceTenantParamsDto,
    @Body() body: DraftInvoiceDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Invoice>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await draftInvoice(
      this.api.writer,
      this.keyStore,
      request,
      body,
      this.depositFacts,
    );
    return idempotentResponse(created.outcome, created.invoice);
  }

  @Get('invoices')
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'List the invoices of the book with their totals (keyset pages)',
    status: 200,
    response: InvoicePageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: InvoiceTenantParamsDto,
    @Query() query: ListInvoicesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<InvoicePage> {
    const afterId = query.cursor === undefined ? undefined : decodeIdCursor(query.cursor);
    const rows = await listInvoices(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      { ...query, ...(afterId === undefined ? {} : { afterId }) },
    );
    return pageOf(rows, query.limit);
  }

  @Get('invoices/:invoiceId')
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one invoice with its lines, taxes and due schedule',
    status: 200,
    response: InvoiceSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: InvoiceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Invoice> {
    return readInvoice(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.invoiceId,
    );
  }

  @Post('invoices/:invoiceId/issue')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.invoice.issue', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Issue a draft: taxes, due schedule, ledger posting and the gap-free number',
    status: 200,
    response: InvoiceSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async issue(
    @Param() params: InvoiceParamsDto,
    @Body() body: IssueDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Invoice>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const issued = await issueInvoice(
      this.api.writer,
      request,
      params.invoiceId,
      body.issuedOn,
      this.now,
      this.depositFacts,
    );
    return idempotentResponse(issued.outcome, issued.invoice);
  }

  @Post('invoices/:invoiceId/cancel')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.invoice.issue', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Cancel a draft invoice (an issued invoice is corrected by a credit note)',
    status: 200,
    response: InvoiceSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async cancel(
    @Param() params: InvoiceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Invoice>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const cancelled = await cancelInvoice(this.api.writer, request, params.invoiceId);
    return idempotentResponse(cancelled.outcome, cancelled.invoice);
  }

  @Post('invoices/:invoiceId/credit-notes')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.invoice.issue', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Request a credit note on an issued invoice (net amount per invoice line)',
    status: 201,
    response: CreditNoteSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestCredit(
    @Param() params: InvoiceParamsDto,
    @Body() body: RequestCreditNoteDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditNote>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const created = await requestCreditNote(this.api.writer, request, params.invoiceId, body);
    return idempotentResponse(created.outcome, created.creditNote);
  }

  @Get('credit-notes/:creditNoteId')
  @RequirePermission('finance.invoice.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one credit note with its lines and tax',
    status: 200,
    response: CreditNoteSchema,
    errors: [403, 404, 503],
  })
  async readCredit(
    @Param() params: CreditNoteParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<CreditNote> {
    return readCreditNote(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.creditNoteId,
    );
  }

  @Post('credit-notes/:creditNoteId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.credit_note.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve and issue a requested credit note (fresh step-up sign-in; never its requester)',
    status: 200,
    response: CreditNoteSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approveCredit(
    @Param() params: CreditNoteParamsDto,
    @Body() body: IssueDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditNote>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideCreditNote(
      this.api.writer,
      request,
      params.creditNoteId,
      { action: 'approve', issuedOn: body.issuedOn },
      this.now,
    );
    return idempotentResponse(decided.outcome, decided.creditNote);
  }

  @Post('credit-notes/:creditNoteId/reject')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.credit_note.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reject a requested credit note (fresh step-up; never its requester)',
    status: 200,
    response: CreditNoteSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async rejectCredit(
    @Param() params: CreditNoteParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CreditNote>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideCreditNote(
      this.api.writer,
      request,
      params.creditNoteId,
      { action: 'reject' },
      this.now,
    );
    return idempotentResponse(decided.outcome, decided.creditNote);
  }
}
