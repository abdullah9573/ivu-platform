import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideRoyaltyRuleRequestSchema,
  ListRoyaltyRulesQuerySchema,
  ProposeRoyaltyRuleRequestSchema,
  RoyaltyRuleParamsSchema,
  RoyaltyRulePageSchema,
  RoyaltyRuleSchema,
  RoyaltyRulesParamsSchema,
  type RoyaltyRule,
  type RoyaltyRulePage,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_ID,
  HQ_TENANT_OBJECT,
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
import { financeCaller, financeWriteRequest } from '../../shared/application/finance-access.js';
import {
  decideRoyaltyRule,
  listRoyaltyRules,
  proposeRoyaltyRule,
  readRoyaltyRule,
} from '../application/royalty-rules.js';

// The royalty rules of a franchise (Milestone 2 task 20; FINF-01, FINF-02;
// decision log 2026-12-25). Every route checks its fee code on the fixed HQ
// object: the rules are kept on the HQ tenant, keyed by the franchise, and a
// franchise's finance staff hold the fee codes only on their franchise. An
// HQ finance officer proposes (`finance.fee.manage`); an HQ finance approver
// approves or rejects after a fresh step-up (`finance.fee.approve`), never
// the proposer (the database checks the code and the two people again).
// Reads take `finance.fee.read`. State changes need an Idempotency-Key;
// nothing is cached.

/** Path of a franchise's royalty rules. */
export class RoyaltyRulesParamsDto extends createZodDto(RoyaltyRulesParamsSchema) {}
/** Path of the routes on one royalty rule version. */
export class RoyaltyRuleParamsDto extends createZodDto(RoyaltyRuleParamsSchema) {}
/** Body of POST /v1/royalty-rules/{franchiseTenantId}/versions. */
export class ProposeRoyaltyRuleDto extends createZodDto(ProposeRoyaltyRuleRequestSchema) {}
/** Body of POST /v1/royalty-rule-versions/{ruleId}/decision. */
export class DecideRoyaltyRuleDto extends createZodDto(DecideRoyaltyRuleRequestSchema) {}
/** Query of GET /v1/royalty-rules/{franchiseTenantId}/versions. */
export class ListRoyaltyRulesQueryDto extends createZodDto(ListRoyaltyRulesQuerySchema) {}

/** A few short fields (API-4). */
const SMALL_BODY = 1024;

@Controller()
export class RoyaltyRulesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('royalty-rules/:franchiseTenantId/versions')
  @RequirePermission('finance.fee.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "One page of a franchise's royalty rule versions",
    status: 200,
    response: RoyaltyRulePageSchema,
    errors: [403, 503],
  })
  async list(
    @Param() params: RoyaltyRulesParamsDto,
    @Query() query: ListRoyaltyRulesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RoyaltyRulePage> {
    return listRoyaltyRules(
      this.api.reader,
      financeCaller(principal, authorization),
      params.franchiseTenantId,
      query,
    );
  }

  @Post('royalty-rules/:franchiseTenantId/versions')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.fee.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Propose a new version of a franchise's royalty terms under a signed agreement version, effective tomorrow or later; an HQ finance approver decides it",
    status: 201,
    response: RoyaltyRuleSchema,
    errors: [403, 409, 422, 503],
  })
  async propose(
    @Param() params: RoyaltyRulesParamsDto,
    @Body() body: ProposeRoyaltyRuleDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoyaltyRule>> {
    const request = financeWriteRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const proposed = await proposeRoyaltyRule(
      this.api.writer,
      request,
      params.franchiseTenantId,
      body,
    );
    return idempotentResponse(proposed.outcome, proposed.rule);
  }

  @Get('royalty-rule-versions/:ruleId')
  @RequirePermission('finance.fee.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one royalty rule version',
    status: 200,
    response: RoyaltyRuleSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: RoyaltyRuleParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RoyaltyRule> {
    return readRoyaltyRule(this.api.reader, financeCaller(principal, authorization), params.ruleId);
  }

  @Post('royalty-rule-versions/:ruleId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.fee.approve', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve or reject a proposed royalty rule version (fresh step-up; never its proposer)',
    status: 200,
    response: RoyaltyRuleSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: RoyaltyRuleParamsDto,
    @Body() body: DecideRoyaltyRuleDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RoyaltyRule>> {
    const request = financeWriteRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decideRoyaltyRule(this.api.writer, request, params.ruleId, body.action);
    return idempotentResponse(decided.outcome, decided.rule);
  }
}
