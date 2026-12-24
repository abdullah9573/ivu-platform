import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import {
  PendingLifecycleChangeListSchema,
  PendingLifecycleChangeQuerySchema,
  type PendingLifecycleChangeList,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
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
import { callerOf } from '../../offboarding/api/offboarding-request.js';
import { listPendingLifecycleChanges } from '../application/pending-changes.js';

// The franchise lifecycle changes waiting for a second HQ person (Milestone 1
// task 15 follow-up 15b; FMS-08; Decisions 9 and 12), for the HQ approvals
// screen. HQ only: the route checks `core.tenant.read` on the fixed HQ
// object (never an id from the request), and the list then shows each
// change only to a caller who holds the code its own approve or review
// route needs, checked again in the database. `mayApprove` is false for the
// requester. Read-only, on the reader pool; no role-catalog change.

/** Query of the list: only pending changes, at most `limit` (1 to 100, default 50). */
export class PendingLifecycleChangeQueryDto extends createZodDto(
  PendingLifecycleChangeQuerySchema,
) {}

/** The pending franchise lifecycle changes for HQ approvers. */
@Controller('franchise-lifecycle-changes')
export class LifecycleChangesController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('core.tenant.read', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Franchise lifecycle changes waiting for a second HQ person that the caller may act on, oldest first',
    status: 200,
    response: PendingLifecycleChangeListSchema,
    errors: [403, 503],
  })
  list(
    @Query() query: PendingLifecycleChangeQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<PendingLifecycleChangeList> {
    return listPendingLifecycleChanges(this.api.reader, callerOf(principal, authorization), query);
  }
}
