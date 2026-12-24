import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideAdjustmentRequestSchema,
  ImportStatementRequestSchema,
  ListReconciliationItemsQuerySchema,
  ProviderStatementParamsSchema,
  ProviderStatementSchema,
  ReconciliationAdjustmentParamsSchema,
  ReconciliationAdjustmentSchema,
  ReconciliationItemPageSchema,
  ReconciliationRunParamsSchema,
  ReconciliationRunSchema,
  ReconciliationTenantParamsSchema,
  RequestAdjustmentRequestSchema,
  DecideStatementVoidRequestSchema,
  RequestStatementVoidRequestSchema,
  StatementVoidParamsSchema,
  StatementVoidSchema,
  ProviderAccountParamsSchema,
  ReconciliationOpeningParamsSchema,
  ReconciliationOpeningSchema,
  RequestOpeningRequestSchema,
  type ReconciliationOpening,
  type StatementVoid,
  type ProviderStatement,
  type ReconciliationAdjustment,
  type ReconciliationItemPage,
  type ReconciliationRun,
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
  type AlertSink,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import { FINANCE_CLOCK } from '../../invoices/api/invoices.controller.js';
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import { decideAdjustment, readAdjustment, requestAdjustment } from '../application/adjustments.js';
import { closeRun, listItems, postRun, readRun, runReconciliation } from '../application/runs.js';
import {
  decideOpening,
  decideStatementVoid,
  importStatement,
  requestOpening,
  readStatement,
  requestStatementVoid,
} from '../application/statements.js';
import type { StatementParser } from '../domain/statement-parser.js';

// Provider statement reconciliation routes of one book (Milestone 1 task 32;
// FINF-05, CMS-FIN-03; SEC-02, TEN-01; threat model API-1, API-2, API-4).
// Each route checks its permission on the book in the path (404 outside the
// caller's subtree). The HQ finance officer (`finance.reconciliation.manage`)
// imports statements, runs the matching and requests adjustments; the HQ
// finance approver (`finance.reconciliation.approve`) posts runs, decides
// adjustments and closes runs after a fresh step-up sign-in, never as the
// requester (the database holds the two-person rule, D16). Finance roles
// that read the ledger read the queue. State changes need an
// Idempotency-Key; nothing is cached.

/** Injection token of the files' object storage, read for statement files. */
export const RECONCILIATION_FILE_STORAGE = Symbol('RECONCILIATION_FILE_STORAGE');
/** Injection token of this environment's StatementParser (undefined until a provider is chosen). */
export const STATEMENT_PARSER = Symbol('STATEMENT_PARSER');
/** Injection token of the sink of the out-of-balance alert. */
export const RECONCILIATION_ALERT_SINK = Symbol('RECONCILIATION_ALERT_SINK');

/** Path of the book's reconciliation routes. */
export class ReconciliationTenantParamsDto extends createZodDto(ReconciliationTenantParamsSchema) {}
/** Path of the routes on one statement. */
export class ProviderStatementParamsDto extends createZodDto(ProviderStatementParamsSchema) {}
/** Path of the routes on one run. */
export class ReconciliationRunParamsDto extends createZodDto(ReconciliationRunParamsSchema) {}
/** Path of the routes on one adjustment. */
export class ReconciliationAdjustmentParamsDto extends createZodDto(
  ReconciliationAdjustmentParamsSchema,
) {}
/** Body of POST .../provider-statements. */
export class ImportStatementDto extends createZodDto(ImportStatementRequestSchema) {}
/** Body of POST .../reconciliation-runs/{runId}/adjustments. */
export class RequestAdjustmentDto extends createZodDto(RequestAdjustmentRequestSchema) {}
/** Body of POST .../reconciliation-adjustments/{adjustmentId}/decision. */
export class DecideAdjustmentDto extends createZodDto(DecideAdjustmentRequestSchema) {}
/** Path of a provider account's routes. */
export class ProviderAccountParamsDto extends createZodDto(ProviderAccountParamsSchema) {}
/** Path of the routes on one opening cutoff. */
export class ReconciliationOpeningParamsDto extends createZodDto(
  ReconciliationOpeningParamsSchema,
) {}
/** Body of POST .../reconciliation-openings. */
export class RequestOpeningDto extends createZodDto(RequestOpeningRequestSchema) {}
/** Path of the routes on one statement void. */
export class StatementVoidParamsDto extends createZodDto(StatementVoidParamsSchema) {}
/** Body of POST .../provider-statements/{statementId}/voids. */
export class RequestStatementVoidDto extends createZodDto(RequestStatementVoidRequestSchema) {}
/** Body of POST .../statement-voids/{voidId}/decision. */
export class DecideStatementVoidDto extends createZodDto(DecideStatementVoidRequestSchema) {}
/** Query of GET .../reconciliation-items. */
export class ListReconciliationItemsQueryDto extends createZodDto(
  ListReconciliationItemsQuerySchema,
) {}

const BOOK = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** A few short fields (API-4). */
const SMALL_BODY = 4 * 1024;

@Controller('tenants/:tenantId')
export class ReconciliationController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(RECONCILIATION_FILE_STORAGE) private readonly storage: ObjectStorage,
    @Inject(STATEMENT_PARSER) private readonly parser: StatementParser | undefined,
    @Inject(FINANCE_CLOCK) private readonly now: () => Date,
    @Inject(RECONCILIATION_ALERT_SINK) private readonly alert: AlertSink,
  ) {}

  @Post('provider-statements')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Import a scanned provider statement file (the same file again answers 200 and imports nothing)',
    status: 201,
    response: ProviderStatementSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async importStatement(
    @Param() params: ReconciliationTenantParamsDto,
    @Body() body: ImportStatementDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ProviderStatement>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const imported = await importStatement(
      this.api.writer,
      this.storage,
      this.parser,
      request,
      body,
      this.now,
    );
    return idempotentResponse(imported.outcome, imported.statement);
  }

  @Get('provider-statements/:statementId')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one imported provider statement',
    status: 200,
    response: ProviderStatementSchema,
    errors: [403, 404, 503],
  })
  async readStatement(
    @Param() params: ProviderStatementParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ProviderStatement> {
    return readStatement(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.statementId,
    );
  }

  @Post('provider-accounts/:providerAccountId/reconciliation-openings')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Request a provider account's opening cutoff: its first statement starts on it; a second person decides",
    status: 201,
    response: ReconciliationOpeningSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestOpening(
    @Param() params: ProviderAccountParamsDto,
    @Body() body: RequestOpeningDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationOpening>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestOpening(
      this.api.writer,
      request,
      params.providerAccountId,
      body,
      this.now,
    );
    return idempotentResponse(requested.outcome, requested.opening);
  }

  @Post('reconciliation-openings/:openingId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.reconciliation.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve or reject an opening cutoff (fresh step-up; never its requester)',
    status: 200,
    response: ReconciliationOpeningSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decideOpening(
    @Param() params: ReconciliationOpeningParamsDto,
    @Body() body: DecideStatementVoidDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationOpening>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideOpening(this.api.writer, request, params.openingId, body.action);
    return idempotentResponse(decided.outcome, decided.opening);
  }

  @Post('provider-statements/:statementId/voids')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request the void of a wrong statement that no run has posted; a second person decides',
    status: 201,
    response: StatementVoidSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestVoid(
    @Param() params: ProviderStatementParamsDto,
    @Body() body: RequestStatementVoidDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StatementVoid>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestStatementVoid(
      this.api.writer,
      request,
      params.statementId,
      body,
    );
    return idempotentResponse(requested.outcome, requested.statementVoid);
  }

  @Post('statement-voids/:voidId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.reconciliation.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve (voiding the statement) or reject a void (fresh step-up; never the requester or the importer)',
    status: 200,
    response: StatementVoidSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decideVoid(
    @Param() params: StatementVoidParamsDto,
    @Body() body: DecideStatementVoidDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StatementVoid>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideStatementVoid(this.api.writer, request, params.voidId, body.action);
    return idempotentResponse(decided.outcome, decided.statementVoid);
  }

  @Post('provider-statements/:statementId/reconciliation-runs')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Match a statement to payments exactly and list what does not match (a proposal; again before posting supersedes it)',
    status: 201,
    response: ReconciliationRunSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async run(
    @Param() params: ProviderStatementParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationRun>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const run = await runReconciliation(this.api.writer, request, params.statementId);
    return idempotentResponse(run.outcome, run.run);
  }

  @Get('reconciliation-runs/:runId')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one reconciliation run with its counts, clearing balance and adjustments',
    status: 200,
    response: ReconciliationRunSchema,
    errors: [403, 404, 503],
  })
  async readRun(
    @Param() params: ReconciliationRunParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ReconciliationRun> {
    return readRun(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.runId,
    );
  }

  @Post('reconciliation-runs/:runId/post')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.reconciliation.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Post a proposed run: provider fees and payouts to the ledger; flags it when clearing does not net to zero (fresh step-up; never its requester)',
    status: 200,
    response: ReconciliationRunSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async post(
    @Param() params: ReconciliationRunParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationRun>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const posted = await postRun(this.api.writer, request, params.runId, this.now, this.alert);
    return idempotentResponse(posted.outcome, posted.run);
  }

  @Post('reconciliation-runs/:runId/close')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.reconciliation.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Close a posted run once nothing is open and clearing nets to zero (fresh step-up; never its requester)',
    status: 200,
    response: ReconciliationRunSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async close(
    @Param() params: ReconciliationRunParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationRun>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const closed = await closeRun(this.api.writer, request, params.runId);
    return idempotentResponse(closed.outcome, closed.run);
  }

  @Get('reconciliation-items')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The unmatched queue: open (or settled) items of posted runs, or of one run',
    status: 200,
    response: ReconciliationItemPageSchema,
    errors: [403, 404, 503],
  })
  async items(
    @Param() params: ReconciliationTenantParamsDto,
    @Query() query: ListReconciliationItemsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ReconciliationItemPage> {
    return listItems(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      query,
    );
  }

  @Post('reconciliation-runs/:runId/adjustments')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.reconciliation.manage', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Request an adjustment of a posted run (an item or the run; or the reversal of an approved one); a second person approves it',
    status: 201,
    response: ReconciliationAdjustmentSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async requestAdjustment(
    @Param() params: ReconciliationRunParamsDto,
    @Body() body: RequestAdjustmentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationAdjustment>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const requested = await requestAdjustment(this.api.writer, request, params.runId, body);
    return idempotentResponse(requested.outcome, requested.adjustment);
  }

  @Get('reconciliation-adjustments/:adjustmentId')
  @RequirePermission('finance.ledger.read', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one reconciliation adjustment',
    status: 200,
    response: ReconciliationAdjustmentSchema,
    errors: [403, 404, 503],
  })
  async readAdjustment(
    @Param() params: ReconciliationAdjustmentParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<ReconciliationAdjustment> {
    return readAdjustment(
      this.api.reader,
      financeCaller(principal, authorization),
      params.tenantId,
      params.adjustmentId,
    );
  }

  @Post('reconciliation-adjustments/:adjustmentId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.reconciliation.approve', BOOK)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve (and post) or reject a requested adjustment (fresh step-up; never its requester)',
    status: 200,
    response: ReconciliationAdjustmentSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: ReconciliationAdjustmentParamsDto,
    @Body() body: DecideAdjustmentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<ReconciliationAdjustment>> {
    const request = financeWriteRequest(principal, authorization, params.tenantId, idempotency);
    const decided = await decideAdjustment(
      this.api.writer,
      request,
      params.adjustmentId,
      body.action,
      this.now,
    );
    return idempotentResponse(decided.outcome, decided.adjustment);
  }
}
