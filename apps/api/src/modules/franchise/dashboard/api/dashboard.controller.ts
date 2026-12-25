import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import {
  FranchiseDashboardParamsSchema,
  FranchiseDashboardSchema,
  type FranchiseDashboard,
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
import { readFranchiseDashboard, type DashboardCaller } from '../application/dashboard.js';

// The franchise dashboard route (Milestone 1 task 34; SRS §27 `GET
// /v1/franchises/{id}/dashboard`, OPS-01). The SRS names the route shape,
// so it keeps `/v1/franchises/{id}` like the lifecycle routes (milestone
// rule "Tenant in the path"); the id is the franchise tenant, checked
// against the caller's server-side scope (404 outside it). The caller
// needs `franchise.dashboard.read` on that franchise (franchise_admin, and
// the HQ franchise director, inherited down from HQ, owner decision
// 2026-12-24; OPS-01 "HQ sees each franchise only with the permission").
// Read-only, on the reader pool; an HQ read is audited first on the writer.

/** Path of the dashboard. */
export class FranchiseDashboardParamsDto extends createZodDto(FranchiseDashboardParamsSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
/** The route template recorded on HQ's audited reads. */
const DASHBOARD_ROUTE = '/v1/franchises/:tenantId/dashboard';

/** The guards did not leave their results: a wiring bug, answered as a 500. */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): DashboardCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The franchise dashboard. */
@Controller('franchises/:tenantId')
export class FranchiseDashboardController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get('dashboard')
  @RequirePermission('franchise.dashboard.read', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "A franchise's own figures (OPS-01): contract, territory, what needs attention, learners, tickets, the month's funnel, last month's statement and the week ahead",
    status: 200,
    response: FranchiseDashboardSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: FranchiseDashboardParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FranchiseDashboard> {
    return readFranchiseDashboard(
      this.api.reader,
      callerOf(principal, authorization),
      params.tenantId,
      new Date(),
      { writer: this.api.writer, route: DASHBOARD_ROUTE },
    );
  }
}
