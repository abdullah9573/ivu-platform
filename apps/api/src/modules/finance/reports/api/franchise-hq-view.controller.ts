import { Controller, Get, Header, Inject, Param, Query } from '@nestjs/common';
import {
  FinanceReportQuerySchema,
  FinanceReportSchema,
  FranchiseHqViewParamsSchema,
  type FinanceReport,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  RequirePermission,
  type DatabaseClients,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { financeCaller } from '../../shared/application/finance-access.js';
import { readFranchiseHqView } from '../application/franchise-hq-view.js';

// A franchise's view of the HQ book (Milestone 2 task 8b; CMS-FIN-06,
// OPS-01): the receivables ageing and the invoices and collections of the
// tuition HQ collects for the franchise's own linked students. The route
// checks `finance.report.read` on the franchise in the path (404 outside
// the caller's subtree); the database checks the same code again and
// refuses HQ itself. Read-only, never cached, not exportable.

/** Path of GET .../finance-reports/{reportCode}/hq-book. */
export class FranchiseHqViewParamsDto extends createZodDto(FranchiseHqViewParamsSchema) {}
/** Query of GET .../finance-reports/{reportCode}/hq-book. */
export class FranchiseHqViewQueryDto extends createZodDto(FinanceReportQuerySchema) {}

const FRANCHISE = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

@Controller('tenants/:tenantId')
export class FranchiseHqViewController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('finance-reports/:reportCode/hq-book')
  @RequirePermission('finance.report.read', FRANCHISE)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "One invoice report of the HQ book limited to the franchise's own linked students (HQ-default tuition counted for the franchise)",
    status: 200,
    response: FinanceReportSchema,
    errors: [403, 404, 422, 503],
  })
  async read(
    @Param() params: FranchiseHqViewParamsDto,
    @Query() query: FranchiseHqViewQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FinanceReport> {
    return readFranchiseHqView(
      this.api.reader,
      financeCaller(principal, authorization),
      params,
      query,
    );
  }
}
