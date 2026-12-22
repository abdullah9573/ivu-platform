import { Controller, Get, Header, Inject } from '@nestjs/common';
import { RetentionRuleListSchema, type RetentionRuleList } from '@ivu/contracts';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  RequirePermission,
  type DatabaseClients,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { privacyCaller } from '../../shared/privacy-access.js';
import { listRetentionRules } from '../application/retention.js';

// The retention schedule as privacy officers see it (Milestone 1 task 46;
// SEC-08, TEN-06): read-only, changed only through reviewed reference data.
// Every pilot default reads `legalReview: pending` until legal confirms it.

@Controller('retention-rules')
export class RetentionRulesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('privacy.dsr.manage', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The retention rules per data category (versioned; pending legal review is shown)',
    status: 200,
    response: RetentionRuleListSchema,
    errors: [403, 503],
  })
  async list(
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<RetentionRuleList> {
    return listRetentionRules(this.api.reader, privacyCaller(principal, authorization));
  }
}
