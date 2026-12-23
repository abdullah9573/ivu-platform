import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  DecideRefundRuleRequestSchema,
  ListRefundRulesQuerySchema,
  ProposeRefundRuleRequestSchema,
  RefundRulesParamsSchema,
  RefundRuleVersionPageSchema,
  RefundRuleVersionParamsSchema,
  RefundRuleVersionSchema,
  type RefundRuleVersion,
  type RefundRuleVersionPage,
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
  decideRefundRule,
  listRefundRules,
  proposeRefundRule,
  readRefundRule,
} from '../application/refund-rules.js';

// The franchise refund rules (Milestone 1 task 54; REG-06, CMS-FIN-03;
// milestone Decisions 36, 45). Every route checks
// `finance.refund_rules.manage` (hq_finance_approver, its only holder) on
// the fixed HQ object: the rules are kept on the HQ tenant, keyed by the
// franchise. One approver proposes a version; a second approves or rejects
// it after a fresh step-up, never the proposer (the database checks the
// permission and the two people again). State changes need an
// Idempotency-Key; nothing is cached.

/** Path of a franchise's refund rules. */
export class RefundRulesParamsDto extends createZodDto(RefundRulesParamsSchema) {}
/** Path of the routes on one rule version. */
export class RefundRuleVersionParamsDto extends createZodDto(RefundRuleVersionParamsSchema) {}
/** Body of POST /v1/refund-rules/{rulesTenantId}/versions. */
export class ProposeRefundRuleDto extends createZodDto(ProposeRefundRuleRequestSchema) {}
/** Body of POST /v1/refund-rule-versions/{versionId}/decision. */
export class DecideRefundRuleDto extends createZodDto(DecideRefundRuleRequestSchema) {}
/** Query of GET /v1/refund-rules/{rulesTenantId}/versions. */
export class ListRefundRulesQueryDto extends createZodDto(ListRefundRulesQuerySchema) {}

/** A few short fields (API-4). */
const SMALL_BODY = 1024;

@Controller()
export class RefundRulesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('refund-rules/:rulesTenantId/versions')
  @RequirePermission('finance.refund_rules.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "One page of a franchise's refund rule versions",
    status: 200,
    response: RefundRuleVersionPageSchema,
    errors: [403, 503],
  })
  async list(
    @Param() params: RefundRulesParamsDto,
    @Query() query: ListRefundRulesQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RefundRuleVersionPage> {
    return listRefundRules(
      this.api.reader,
      financeCaller(principal, authorization),
      params.rulesTenantId,
      query,
    );
  }

  @Post('refund-rules/:rulesTenantId/versions')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequirePermission('finance.refund_rules.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Propose a new version of a franchise's refund rules, effective tomorrow or later; a second HQ finance approver decides it",
    status: 201,
    response: RefundRuleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async propose(
    @Param() params: RefundRulesParamsDto,
    @Body() body: ProposeRefundRuleDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RefundRuleVersion>> {
    const request = financeWriteRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const proposed = await proposeRefundRule(this.api.writer, request, params.rulesTenantId, body);
    return idempotentResponse(proposed.outcome, proposed.rule);
  }

  @Get('refund-rule-versions/:versionId')
  @RequirePermission('finance.refund_rules.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Read one refund rule version',
    status: 200,
    response: RefundRuleVersionSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: RefundRuleVersionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RefundRuleVersion> {
    return readRefundRule(
      this.api.reader,
      financeCaller(principal, authorization),
      params.versionId,
    );
  }

  @Post('refund-rule-versions/:versionId/decision')
  @Idempotent()
  @BodyLimit(SMALL_BODY)
  @RequireStepUp()
  @RequirePermission('finance.refund_rules.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve or reject a proposed refund rule version (fresh step-up; never its proposer)',
    status: 200,
    response: RefundRuleVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async decide(
    @Param() params: RefundRuleVersionParamsDto,
    @Body() body: DecideRefundRuleDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<RefundRuleVersion>> {
    const request = financeWriteRequest(principal, authorization, HQ_TENANT_ID, idempotency);
    const decided = await decideRefundRule(this.api.writer, request, params.versionId, body.action);
    return idempotentResponse(decided.outcome, decided.rule);
  }
}
